import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Get a fresh DO stub keyed by name (each test uses a unique name for isolation). */
function getStub(name: string) {
	const id = env.SESSIONS_DO.idFromName(name);
	return env.SESSIONS_DO.get(id);
}

/** Send an RPC request to a DO stub and parse the JSON response. */
async function rpc(stub: DurableObjectStub, method: string, params: Record<string, unknown> = {}) {
	const res = await stub.fetch(
		new Request("https://do/rpc", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ method, params }),
		}),
	);
	return { status: res.status, body: await res.json() };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("SessionDO", () => {
	// -----------------------------------------------------------------------
	// addTurn
	// -----------------------------------------------------------------------

	describe("addTurn", () => {
		it("stores a turn and returns turnNumber", async () => {
			const stub = getStub("addTurn-basic");
			const { status, body } = await rpc(stub, "addTurn", {
				sessionId: "sess-1",
				role: "user",
				content: "Hello world",
				messageId: 100,
			});

			expect(status).toBe(200);
			expect(body).toEqual({ ok: true, turnNumber: 1 });
		});

		it("creates session metadata on first turn", async () => {
			const stub = getStub("addTurn-meta");
			await rpc(stub, "addTurn", {
				sessionId: "sess-meta",
				role: "user",
				content: "First message",
			});

			// Verify session exists by querying active session
			const { body } = await rpc(stub, "getActiveSession");
			expect(body.sessionId).toBe("sess-meta");
		});

		it("updates last_activity_at on subsequent turns", async () => {
			const stub = getStub("addTurn-activity");
			// Turn 1
			await rpc(stub, "addTurn", {
				sessionId: "sess-act",
				role: "user",
				content: "First",
			});
			// Turn 2 (same session — should update activity)
			const { body } = await rpc(stub, "addTurn", {
				sessionId: "sess-act",
				role: "assistant",
				content: "Response here",
			});

			expect(body).toEqual({ ok: true, turnNumber: 2 });

			// Verify session is still active (activity was touched)
			const active = await rpc(stub, "getActiveSession");
			expect(active.body.sessionId).toBe("sess-act");
		});

		it("increments turn_number correctly across multiple turns", async () => {
			const stub = getStub("addTurn-increment");

			const r1 = await rpc(stub, "addTurn", {
				sessionId: "sess-inc",
				role: "user",
				content: "Turn 1",
			});
			expect(r1.body.turnNumber).toBe(1);

			const r2 = await rpc(stub, "addTurn", {
				sessionId: "sess-inc",
				role: "assistant",
				content: "Turn 2",
			});
			expect(r2.body.turnNumber).toBe(2);

			const r3 = await rpc(stub, "addTurn", {
				sessionId: "sess-inc",
				role: "user",
				content: "Turn 3",
			});
			expect(r3.body.turnNumber).toBe(3);
		});
	});

	// -----------------------------------------------------------------------
	// getActiveSession
	// -----------------------------------------------------------------------

	describe("getActiveSession", () => {
		it("returns session within 240-min window", async () => {
			const stub = getStub("active-found");
			await rpc(stub, "addTurn", {
				sessionId: "sess-active",
				role: "user",
				content: "Active session",
			});

			const { body } = await rpc(stub, "getActiveSession");
			expect(body.sessionId).toBe("sess-active");
		});

		it("returns null when no active session", async () => {
			const stub = getStub("active-empty");
			const { body } = await rpc(stub, "getActiveSession");
			expect(body.sessionId).toBeNull();
		});
	});

	// -----------------------------------------------------------------------
	// lookupTurnSession
	// -----------------------------------------------------------------------

	describe("lookupTurnSession", () => {
		it("finds session by messageId", async () => {
			const stub = getStub("lookup-found");
			await rpc(stub, "addTurn", {
				sessionId: "sess-lookup",
				role: "user",
				content: "Track this",
				messageId: 42,
			});

			const { body } = await rpc(stub, "lookupTurnSession", { messageId: 42 });
			expect(body.sessionId).toBe("sess-lookup");
		});

		it("returns null for unknown messageId (stale reply fallback)", async () => {
			const stub = getStub("lookup-miss");
			const { body } = await rpc(stub, "lookupTurnSession", { messageId: 99999 });
			expect(body.sessionId).toBeNull();
		});
	});

	// -----------------------------------------------------------------------
	// getContextForInjection
	// -----------------------------------------------------------------------

	describe("getContextForInjection", () => {
		it("returns formatted turns for a known session", async () => {
			const stub = getStub("context-format");
			await rpc(stub, "addTurn", {
				sessionId: "sess-ctx",
				role: "user",
				content: "What is the weather?",
				messageId: 200,
			});
			await rpc(stub, "addTurn", {
				sessionId: "sess-ctx",
				role: "assistant",
				content: "It is sunny today.",
				messageId: 201,
			});

			const { body } = await rpc(stub, "getContextForInjection", { sessionId: "sess-ctx" });
			expect(body.context).toContain("**User:** What is the weather?");
			expect(body.context).toContain("**V:** It is sunny today.");
		});

		it("returns empty string for unknown session", async () => {
			const stub = getStub("context-empty");
			const { body } = await rpc(stub, "getContextForInjection", { sessionId: "sess-nonexistent" });
			expect(body.context).toBe("");
		});

		it("respects custom maxChars parameter", async () => {
			const stub = getStub("context-maxchars");
			// Add enough content to exceed a small maxChars
			await rpc(stub, "addTurn", {
				sessionId: "sess-max",
				role: "user",
				content: "A".repeat(100),
			});
			await rpc(stub, "addTurn", {
				sessionId: "sess-max",
				role: "assistant",
				content: "B".repeat(100),
			});

			const { body } = await rpc(stub, "getContextForInjection", {
				sessionId: "sess-max",
				maxChars: 50,
			});
			// Should be truncated
			expect(body.context.length).toBeLessThanOrEqual(50 + "[truncated]".length + 2);
		});
	});

	// -----------------------------------------------------------------------
	// Multiple sessions
	// -----------------------------------------------------------------------

	describe("multiple sessions", () => {
		it("creates separate sessions correctly within the same DO", async () => {
			const stub = getStub("multi-session");

			await rpc(stub, "addTurn", {
				sessionId: "sess-A",
				role: "user",
				content: "Session A message",
				messageId: 300,
			});
			await rpc(stub, "addTurn", {
				sessionId: "sess-B",
				role: "user",
				content: "Session B message",
				messageId: 301,
			});

			// Lookup should find correct session for each messageId
			const lookupA = await rpc(stub, "lookupTurnSession", { messageId: 300 });
			expect(lookupA.body.sessionId).toBe("sess-A");

			const lookupB = await rpc(stub, "lookupTurnSession", { messageId: 301 });
			expect(lookupB.body.sessionId).toBe("sess-B");

			// Context injection returns only turns for the requested session
			const ctxA = await rpc(stub, "getContextForInjection", { sessionId: "sess-A" });
			expect(ctxA.body.context).toContain("Session A message");
			expect(ctxA.body.context).not.toContain("Session B message");
		});

		it("getActiveSession returns the most recently active session", async () => {
			const stub = getStub("multi-active");

			// Session A first
			await rpc(stub, "addTurn", {
				sessionId: "sess-older",
				role: "user",
				content: "Older session",
			});

			// Session B second (more recent)
			await rpc(stub, "addTurn", {
				sessionId: "sess-newer",
				role: "user",
				content: "Newer session",
			});

			const { body } = await rpc(stub, "getActiveSession");
			expect(body.sessionId).toBe("sess-newer");
		});
	});

	// -----------------------------------------------------------------------
	// Session isolation (briefing/scheduled exclusion)
	// -----------------------------------------------------------------------

	describe("session isolation", () => {
		it("getActiveSession excludes briefing-* sessions", async () => {
			const stub = getStub("iso-briefing");
			await rpc(stub, "addTurn", {
				sessionId: "briefing-2026-03-30-abc12345",
				role: "user",
				content: "Daily briefing content",
			});

			const { body } = await rpc(stub, "getActiveSession");
			expect(body.sessionId).toBeNull();
		});

		it("getActiveSession excludes scheduled-* sessions", async () => {
			const stub = getStub("iso-scheduled");
			await rpc(stub, "addTurn", {
				sessionId: "scheduled-task1-1711800000000",
				role: "user",
				content: "Scheduled task content",
			});

			const { body } = await rpc(stub, "getActiveSession");
			expect(body.sessionId).toBeNull();
		});

		it("getActiveSession returns ad-hoc session when briefing also exists", async () => {
			const stub = getStub("iso-adhoc-over-briefing");
			await rpc(stub, "addTurn", {
				sessionId: "briefing-2026-03-30-xyz99999",
				role: "user",
				content: "Briefing content",
			});
			await rpc(stub, "addTurn", {
				sessionId: "tg-12345-abcdef",
				role: "user",
				content: "User DM message",
			});

			const { body } = await rpc(stub, "getActiveSession");
			expect(body.sessionId).toBe("tg-12345-abcdef");
		});

		it("getActiveSession returns tg- session even when briefing is more recent", async () => {
			const stub = getStub("iso-tg-over-recent-briefing");
			// tg- session first (older)
			await rpc(stub, "addTurn", {
				sessionId: "tg-99999-oldmsg",
				role: "user",
				content: "Earlier user message",
			});
			// briefing session second (more recent last_activity_at)
			await rpc(stub, "addTurn", {
				sessionId: "briefing-2026-03-30-late99",
				role: "user",
				content: "Later briefing",
			});

			const { body } = await rpc(stub, "getActiveSession");
			expect(body.sessionId).toBe("tg-99999-oldmsg");
		});
	});

	// -----------------------------------------------------------------------
	// Error handling
	// -----------------------------------------------------------------------

	describe("error handling", () => {
		it("returns 400 for unknown RPC method", async () => {
			const stub = getStub("error-unknown");
			const { status, body } = await rpc(stub, "unknownMethod" as string);
			expect(status).toBe(400);
			expect(body.error).toContain("Unknown method");
		});

		it("returns 500 for malformed request body", async () => {
			const stub = getStub("error-malformed");
			const res = await stub.fetch(
				new Request("https://do/rpc", {
					method: "POST",
					body: "not json",
				}),
			);
			expect(res.status).toBe(500);
		});
	});

	// -----------------------------------------------------------------------
	// alarm (deferred summarization)
	// -----------------------------------------------------------------------

	describe("alarm — deferred summarization", () => {
		it("archives turns to D1 session_turns on alarm", async () => {
			const stub = getStub("alarm-archive");
			// Add turns
			await rpc(stub, "addTurn", {
				sessionId: "sess-alarm-1",
				role: "user",
				content: "Hello from user",
			});
			await rpc(stub, "addTurn", {
				sessionId: "sess-alarm-1",
				role: "assistant",
				content: "Hello from assistant",
			});

			// Trigger alarm with mock LLM
			const { body } = await rpc(stub, "_triggerAlarm", {
				mockLlmResponse: "User asked for a greeting. Agent replied. Outcome: success.",
			});

			expect(body.turnsArchived).toBe(2);

			// Verify turns in D1 session_turns
			const d1Result = await env.DB.prepare(
				"SELECT session_id, turn_number, role, content FROM session_turns WHERE session_id = ? ORDER BY turn_number",
			)
				.bind("sess-alarm-1")
				.all();

			expect(d1Result.results.length).toBe(2);
			expect(d1Result.results[0].role).toBe("user");
			expect(d1Result.results[0].content).toBe("Hello from user");
			expect(d1Result.results[1].role).toBe("assistant");
			expect(d1Result.results[1].content).toBe("Hello from assistant");
		});

		it("writes summary to D1 memory_entries with session_id", async () => {
			const stub = getStub("alarm-summary");
			await rpc(stub, "addTurn", {
				sessionId: "sess-alarm-2",
				role: "user",
				content: "Summarize this",
			});
			await rpc(stub, "addTurn", {
				sessionId: "sess-alarm-2",
				role: "assistant",
				content: "Here is your summary.",
			});

			const summaryText = "The user requested a summary. The agent provided one. Outcome: success.";
			const { body } = await rpc(stub, "_triggerAlarm", {
				mockLlmResponse: summaryText,
			});

			expect(body.summarized).toBe(true);
			expect(body.sessionId).toBe("sess-alarm-2");

			// Verify summary in D1
			const d1Result = await env.DB.prepare(
				"SELECT title, content, category, session_id FROM memory_entries WHERE id = ?",
			)
				.bind("summary-sess-alarm-2")
				.first();

			expect(d1Result).toBeTruthy();
			expect(d1Result?.title).toBe("Session summary: sess-alarm-2");
			expect(d1Result?.content).toBe(summaryText);
			expect(d1Result?.category).toBe("chat");
			expect(d1Result?.session_id).toBe("sess-alarm-2");
		});

		it("sets summary_status to draft after successful alarm", async () => {
			const stub = getStub("alarm-draft");
			await rpc(stub, "addTurn", {
				sessionId: "sess-alarm-3",
				role: "user",
				content: "Draft test",
			});

			await rpc(stub, "_triggerAlarm", {
				mockLlmResponse: "Simple summary of draft test session.",
			});

			// Trigger alarm again — session should be status=draft now
			// The second alarm should still find it (draft != archived)
			const { body: secondResult } = await rpc(stub, "_triggerAlarm", {
				mockLlmResponse: "Updated summary after re-trigger.",
			});

			// Draft sessions are still eligible for re-summarization
			expect(secondResult.summarized).toBe(true);
		});

		it("is a no-op when no turns exist", async () => {
			const stub = getStub("alarm-empty");
			// Don't add any turns — just trigger alarm
			const { body } = await rpc(stub, "_triggerAlarm", {
				mockLlmResponse: "Should not be called",
			});

			expect(body.summarized).toBe(false);
			expect(body.sessionId).toBeNull();
			expect(body.turnsArchived).toBe(0);
		});

		it("on LLM failure: still archives turns to D1 (non-destructive)", async () => {
			const stub = getStub("alarm-llm-fail");
			await rpc(stub, "addTurn", {
				sessionId: "sess-alarm-fail",
				role: "user",
				content: "This should still be archived",
			});
			await rpc(stub, "addTurn", {
				sessionId: "sess-alarm-fail",
				role: "assistant",
				content: "Even on LLM failure",
			});

			// Trigger alarm with LLM failure
			const { body } = await rpc(stub, "_triggerAlarm", {
				mockLlmFailure: true,
			});

			expect(body.summarized).toBe(false);
			expect(body.turnsArchived).toBe(2);
			expect(body.error).toContain("LLM failed");

			// Verify turns were still archived to D1
			const d1Result = await env.DB.prepare(
				"SELECT COUNT(*) as count FROM session_turns WHERE session_id = ?",
			)
				.bind("sess-alarm-fail")
				.first();

			expect(d1Result?.count).toBe(2);

			// Verify no summary was written
			const summaryResult = await env.DB.prepare(
				"SELECT COUNT(*) as count FROM memory_entries WHERE id = ?",
			)
				.bind("summary-sess-alarm-fail")
				.first();

			expect(summaryResult?.count).toBe(0);
		});

		it("scrubs credentials and PII from summary before D1 write", async () => {
			const stub = getStub("alarm-scrub");
			await rpc(stub, "addTurn", {
				sessionId: "sess-alarm-scrub",
				role: "user",
				content: "Check my credentials",
			});

			// Mock LLM returns a summary containing credential + PII patterns
			// sk-<32+ alphanumeric> matches the openai_anthropic_key pattern
			const fakeKey = "sk-abcdefghijklmnopqrstuvwxyz1234567890ABCD";
			const summaryWithCred = `User asked about credentials. Found API key ${fakeKey} and SSN 123-45-6789.`;
			const { body } = await rpc(stub, "_triggerAlarm", {
				mockLlmResponse: summaryWithCred,
			});

			expect(body.summarized).toBe(true);

			// Read back from D1 and check that the credential was scrubbed
			const d1Result = await env.DB.prepare("SELECT content FROM memory_entries WHERE id = ?")
				.bind("summary-sess-alarm-scrub")
				.first();

			expect(d1Result).toBeTruthy();
			// The raw credential should NOT appear in the stored content
			expect(d1Result?.content).not.toContain(fakeKey);
			// SSN should also be scrubbed
			expect(d1Result?.content).not.toContain("123-45-6789");
		});

		it("replaces summary on re-trigger (draft is wholesale replaced)", async () => {
			const stub = getStub("alarm-replace");
			await rpc(stub, "addTurn", {
				sessionId: "sess-alarm-replace",
				role: "user",
				content: "First message",
			});

			// First alarm
			await rpc(stub, "_triggerAlarm", {
				mockLlmResponse: "First summary version.",
			});

			// Add another turn and re-trigger
			await rpc(stub, "addTurn", {
				sessionId: "sess-alarm-replace",
				role: "assistant",
				content: "Second message",
			});

			await rpc(stub, "_triggerAlarm", {
				mockLlmResponse: "Updated summary version.",
			});

			// Verify the summary was replaced (INSERT OR REPLACE)
			const d1Result = await env.DB.prepare("SELECT content FROM memory_entries WHERE id = ?")
				.bind("summary-sess-alarm-replace")
				.first();

			expect(d1Result?.content).toBe("Updated summary version.");
		});
	});
});
