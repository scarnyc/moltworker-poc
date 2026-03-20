/**
 * Shared R2 response polling — used by both scheduled briefings and
 * ad-hoc Telegram delegation to wait for OpenClaw's response file.
 *
 * OpenClaw writes its response to `sessions/{id}/current/response.md`
 * in R2 when done. This module polls that key at a fixed interval
 * until the file appears or a timeout is reached.
 */

/** Default polling interval: 10 seconds between R2 get() attempts. */
export const POLL_INTERVAL_MS = 10_000;

/** Default polling timeout: 5 minutes max wait for OpenClaw response. */
export const POLL_TIMEOUT_MS = 300_000;

/**
 * Poll R2 for a response file, returning its text content or null on timeout.
 *
 * Retries on transient R2 errors (network hiccups, 500s) — only gives up
 * when the deadline passes.
 */
export async function pollForResponse(
	r2: R2Bucket,
	key: string,
	timeoutMs: number = POLL_TIMEOUT_MS,
	intervalMs: number = POLL_INTERVAL_MS,
): Promise<string | null> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		try {
			const obj = await r2.get(key);
			if (obj) {
				return obj.text();
			}
		} catch (err) {
			console.error(
				`[poll-response] Transient R2 error polling ${key}, will retry: ${err instanceof Error ? err.message : String(err)}`,
			);
		}
		await new Promise((resolve) => setTimeout(resolve, intervalMs));
	}
	return null;
}
