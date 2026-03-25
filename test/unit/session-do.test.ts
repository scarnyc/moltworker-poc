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
});
