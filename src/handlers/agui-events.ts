/**
 * POST /api/agui/events — AG-UI SSE event stream
 *
 * Streams AG-UI protocol events for a given run to the caller via
 * Server-Sent Events (SSE). Events are written to R2 by the agent loop
 * under `sessions/{runId}/events/{seqnum}.json` and polled here.
 *
 * Security invariants enforced:
 *   #1 — credential filter applied to every event before streaming
 *   #2 — SSE connection audited on connect
 */
import type { Context } from "hono";
import { formatSseEvent } from "../agui/event-types";
import type { AguiEvent } from "../agui/event-types";
import { filterCredentials } from "../security/credential-filter";
import { AuditLogger } from "../services/audit-logger";
import type { Env } from "../types";

/** Maximum time (ms) to poll for events before closing the stream. */
const MAX_POLL_DURATION_MS = 5 * 60 * 1000;

/** Interval (ms) between R2 polls when no new event is found. */
const POLL_INTERVAL_MS = 1_000;

export async function handleAguiEvents(c: Context<{ Bindings: Env }>): Promise<Response> {
	const env = c.env;
	const requestId = c.req.header("X-Request-Id") ?? crypto.randomUUID();

	// Validate required query parameters
	const threadId = c.req.query("threadId");
	const runId = c.req.query("runId");

	if (!threadId || !runId) {
		return c.json({ error: "threadId and runId query parameters required" }, 400);
	}

	// Invariant #2: audit every SSE connection
	const logger = new AuditLogger(env.DB);
	await logger.log({
		request_id: requestId,
		action: "agui_sse_connected",
		actor: "system",
		details: JSON.stringify({ threadId, runId }),
	});

	// Set up SSE stream via TransformStream
	const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
	const writer = writable.getWriter();
	const encoder = new TextEncoder();

	/**
	 * Write a single event to the SSE stream.
	 * Invariant #1: all event data is passed through the credential filter
	 * before being written to the stream.
	 */
	async function writeEvent(event: AguiEvent): Promise<void> {
		// Invariant #1: filter credentials from serialized event data
		const sanitized = JSON.parse(filterCredentials(JSON.stringify(event))) as AguiEvent;
		await writer.write(encoder.encode(formatSseEvent(sanitized)));
	}

	// Stream event loop runs in background via waitUntil
	c.executionCtx.waitUntil(
		(async () => {
			try {
				// Emit RUN_STARTED as the opening event
				await writeEvent({
					type: "RUN_STARTED",
					timestamp: new Date().toISOString(),
					runId,
					threadId,
				});

				// Poll R2 for sequenced agent events.
				// Agent loop writes: sessions/{runId}/events/000001.json, 000002.json, …
				// Events are 1-indexed — start at 1 to match the file naming convention.
				let seqNum = 1;
				const start = Date.now();

				while (Date.now() - start < MAX_POLL_DURATION_MS) {
					const key = `sessions/${runId}/events/${String(seqNum).padStart(6, "0")}.json`;
					const obj = await env.R2.get(key);

					if (obj !== null) {
						let event: AguiEvent;
						try {
							const raw = JSON.parse(await obj.text());
							if (
								!raw ||
								typeof raw !== "object" ||
								typeof raw.type !== "string"
							) {
								console.error(
									`[agui-events] Invalid event shape at seq ${seqNum} for run ${runId}`,
								);
								seqNum++;
								continue;
							}
							event = raw as AguiEvent;
						} catch {
							console.error(`[agui-events] Malformed event JSON at seq ${seqNum} for run ${runId}`);
							seqNum++;
							continue;
						}
						await writeEvent(event);
						seqNum++;

						// Terminal events close the stream
						if (event.type === "RUN_FINISHED" || event.type === "RUN_ERROR") {
							return;
						}
					} else {
						// No event yet — wait before next poll
						await new Promise<void>((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
					}
				}

				// Timed out without a terminal event
				await writeEvent({
					type: "RUN_ERROR",
					timestamp: new Date().toISOString(),
					runId,
					error: "Event stream timed out after 5 minutes",
				});
			} catch (error) {
				const message = error instanceof Error ? error.message : "Unknown error";
				try {
					await writeEvent({
						type: "RUN_ERROR",
						timestamp: new Date().toISOString(),
						runId,
						error: filterCredentials(message),
					});
				} catch {
					console.error(`[agui-events] Failed to write error event for run ${runId}`);
				}
			} finally {
				try {
					await writer.close();
				} catch {
					// Client already disconnected
				}
			}
		})(),
	);

	return new Response(readable, {
		headers: {
			"Content-Type": "text/event-stream",
			"Cache-Control": "no-cache",
			Connection: "keep-alive",
			"X-Request-Id": requestId,
		},
	});
}
