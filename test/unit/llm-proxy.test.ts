import { Hono } from "hono";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { handleLlmProxy } from "../../src/handlers/llm-proxy";
import { sandboxAuth } from "../../src/security/sandbox-auth";
import type { Env } from "../../src/types";

const mockFetch = vi.fn();
vi.stubGlobal("fetch", mockFetch);

function createTestApp() {
	const app = new Hono<{ Bindings: Env }>();
	// Mirror worker.ts: auth enforced by sandboxAuth() middleware, not by the handler
	app.use("/api/sandbox/*", sandboxAuth());
	app.post("/api/sandbox/llm/*", handleLlmProxy);
	return app;
}

function createMockDB() {
	const runFn = vi.fn().mockResolvedValue({ success: true });
	const bindFn = vi.fn().mockReturnValue({ run: runFn });
	const firstFn = vi.fn().mockResolvedValue(null); // AuditLogger.fetchPrevHash() calls prepare().first()
	const prepareFn = vi.fn().mockReturnValue({ bind: bindFn, first: firstFn });
	return {
		prepare: prepareFn,
		batch: vi.fn().mockResolvedValue([{ success: true }]),
		_bind: bindFn,
		_run: runFn,
	};
}

const mockDB = createMockDB();

const testEnv = {
	OPENAI_API_KEY: "sk-test-openai-key-123456",
	AI_GATEWAY_URL: "https://gateway.ai.cloudflare.com/v1/acct/gw",
	SANDBOX_AUTH_TOKEN: "valid-sandbox-token",
	DB: mockDB,
} as unknown as Env;

describe("LLM Proxy", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it("rejects request without SANDBOX_AUTH_TOKEN", async () => {
		const app = createTestApp();
		const res = await app.request(
			new Request("http://localhost/api/sandbox/llm/v1/chat/completions", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ model: "gpt-4.5", messages: [] }),
			}),
			undefined,
			testEnv,
		);
		expect(res.status).toBe(401);
	});

	it("forwards request to AI Gateway with OPENAI_API_KEY injected", async () => {
		mockFetch.mockResolvedValueOnce(
			new Response(JSON.stringify({ choices: [{ message: { content: "Hello" } }] }), {
				status: 200,
				headers: { "Content-Type": "application/json" },
			}),
		);

		const app = createTestApp();
		const res = await app.request(
			new Request("http://localhost/api/sandbox/llm/v1/chat/completions", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer valid-sandbox-token",
				},
				body: JSON.stringify({
					model: "gpt-4.5",
					messages: [{ role: "user", content: "Hello" }],
				}),
			}),
			undefined,
			testEnv,
		);

		expect(res.status).toBe(200);

		// Verify the forwarded request has the real API key
		const forwardedCall = mockFetch.mock.calls[0];
		if (!forwardedCall) throw new Error("fetch was not called");
		const forwardedUrl = forwardedCall[0] as string;
		expect(forwardedUrl).toContain("gateway.ai.cloudflare.com");

		const forwardedHeaders = (forwardedCall[1] as RequestInit).headers as Record<string, string>;
		expect(forwardedHeaders.Authorization).toBe("Bearer sk-test-openai-key-123456");
	});

	it("strips SANDBOX_AUTH_TOKEN from forwarded request", async () => {
		mockFetch.mockResolvedValueOnce(new Response("{}", { status: 200 }));

		const app = createTestApp();
		await app.request(
			new Request("http://localhost/api/sandbox/llm/v1/chat/completions", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer valid-sandbox-token",
				},
				body: JSON.stringify({ model: "gpt-4.5", messages: [] }),
			}),
			undefined,
			testEnv,
		);

		// Forwarded auth must be OPENAI_API_KEY, not SANDBOX_AUTH_TOKEN
		const forwardedCall = mockFetch.mock.calls[0];
		if (!forwardedCall) throw new Error("fetch was not called");
		const forwardedHeaders = (forwardedCall[1] as RequestInit).headers as Record<string, string>;
		expect(forwardedHeaders.Authorization).not.toContain("valid-sandbox-token");
	});

	it("preserves the path suffix for OpenAI-compatible routing", async () => {
		mockFetch.mockResolvedValueOnce(new Response("{}", { status: 200 }));

		const app = createTestApp();
		await app.request(
			new Request("http://localhost/api/sandbox/llm/v1/chat/completions", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer valid-sandbox-token",
				},
				body: JSON.stringify({ model: "gpt-4.5", messages: [] }),
			}),
			undefined,
			testEnv,
		);

		const forwardedCall = mockFetch.mock.calls[0];
		if (!forwardedCall) throw new Error("fetch was not called");
		const forwardedUrl = forwardedCall[0] as string;
		expect(forwardedUrl).toContain("/v1/chat/completions");
	});

	it("returns 502 if AI Gateway is unreachable", async () => {
		mockFetch.mockRejectedValueOnce(new Error("Connection refused"));

		const app = createTestApp();
		const res = await app.request(
			new Request("http://localhost/api/sandbox/llm/v1/chat/completions", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer valid-sandbox-token",
				},
				body: JSON.stringify({ model: "gpt-4.5", messages: [] }),
			}),
			undefined,
			testEnv,
		);
		expect(res.status).toBe(502);
	});

	it("returns 403 for guardrails prompt block (code 2016)", async () => {
		mockFetch.mockResolvedValueOnce(
			new Response(JSON.stringify({ err_code: 2016, message: "Prompt blocked" }), {
				status: 400,
				headers: { "Content-Type": "application/json" },
			}),
		);

		const app = createTestApp();
		const res = await app.request(
			new Request("http://localhost/api/sandbox/llm/v1/chat/completions", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer valid-sandbox-token",
				},
				body: JSON.stringify({ model: "gpt-4.5", messages: [{ role: "user", content: "bad" }] }),
			}),
			undefined,
			testEnv,
		);

		expect(res.status).toBe(403);
		const body = (await res.json()) as { error: { type: string; code: number; message: string } };
		expect(body.error.type).toBe("guardrails_block");
		expect(body.error.code).toBe(2016);
		expect(body.error.message).toContain("prompt_blocked");
	});

	it("returns 403 for guardrails response block (code 2017)", async () => {
		mockFetch.mockResolvedValueOnce(
			new Response(JSON.stringify({ err_code: 2017, message: "Response blocked" }), {
				status: 403,
				headers: { "Content-Type": "application/json" },
			}),
		);

		const app = createTestApp();
		const res = await app.request(
			new Request("http://localhost/api/sandbox/llm/v1/chat/completions", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer valid-sandbox-token",
				},
				body: JSON.stringify({ model: "gpt-4.5", messages: [{ role: "user", content: "test" }] }),
			}),
			undefined,
			testEnv,
		);

		expect(res.status).toBe(403);
		const body = (await res.json()) as { error: { type: string; code: number; message: string } };
		expect(body.error.type).toBe("guardrails_block");
		expect(body.error.code).toBe(2017);
		expect(body.error.message).toContain("response_blocked");
	});

	it("passes through non-guardrails 400 errors unchanged", async () => {
		mockFetch.mockResolvedValueOnce(
			new Response(JSON.stringify({ error: "bad request" }), {
				status: 400,
				headers: { "Content-Type": "application/json" },
			}),
		);

		const app = createTestApp();
		const res = await app.request(
			new Request("http://localhost/api/sandbox/llm/v1/chat/completions", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer valid-sandbox-token",
				},
				body: JSON.stringify({ model: "gpt-4.5", messages: [] }),
			}),
			undefined,
			testEnv,
		);

		expect(res.status).toBe(400);
		const body = (await res.json()) as { error: string };
		expect(body.error).toBe("bad request");
	});

	it("audits guardrails block to D1 via AuditLogger", async () => {
		// AuditLogger uses db.prepare with prev_hash/entry_hash columns
		const batchFn = vi.fn().mockResolvedValue([{ success: true }]);
		const auditDB = createMockDB();
		(auditDB as Record<string, unknown>).batch = batchFn;
		const auditEnv = { ...testEnv, DB: auditDB } as unknown as Env;

		mockFetch.mockResolvedValueOnce(
			new Response(JSON.stringify({ err_code: 2016, message: "Prompt blocked" }), {
				status: 400,
				headers: { "Content-Type": "application/json" },
			}),
		);

		const app = createTestApp();
		await app.request(
			new Request("http://localhost/api/sandbox/llm/v1/chat/completions", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer valid-sandbox-token",
				},
				body: JSON.stringify({ model: "gpt-4.5", messages: [{ role: "user", content: "bad" }] }),
			}),
			undefined,
			auditEnv,
		);

		// AuditLogger calls db.batch() which wraps the INSERT with hash chain
		expect(batchFn).toHaveBeenCalled();
		// The prepare call should include prev_hash and entry_hash columns
		expect(auditDB.prepare).toHaveBeenCalledWith(expect.stringContaining("prev_hash"));
	});

	it("rejects malformed request body", async () => {
		const app = createTestApp();
		const res = await app.request(
			new Request("http://localhost/api/sandbox/llm/v1/chat/completions", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer valid-sandbox-token",
				},
				body: "not json",
			}),
			undefined,
			testEnv,
		);
		expect(res.status).toBe(400);
	});

	describe("path allowlist (ALLOWED_LLM_PATHS)", () => {
		it("allows /v1/chat/completions", async () => {
			mockFetch.mockResolvedValueOnce(new Response("{}", { status: 200 }));
			const app = createTestApp();
			const res = await app.request(
				new Request("http://localhost/api/sandbox/llm/v1/chat/completions", {
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						Authorization: "Bearer valid-sandbox-token",
					},
					body: JSON.stringify({ model: "gpt-4.5", messages: [] }),
				}),
				undefined,
				testEnv,
			);
			expect(res.status).not.toBe(400);
		});

		it("allows /v1/responses", async () => {
			mockFetch.mockResolvedValueOnce(new Response("{}", { status: 200 }));
			const app = createTestApp();
			const res = await app.request(
				new Request("http://localhost/api/sandbox/llm/v1/responses", {
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						Authorization: "Bearer valid-sandbox-token",
					},
					body: JSON.stringify({ model: "gpt-4.5", input: "Hello" }),
				}),
				undefined,
				testEnv,
			);
			expect(res.status).not.toBe(400);
		});

		it("allows /v1/embeddings", async () => {
			mockFetch.mockResolvedValueOnce(new Response("{}", { status: 200 }));
			const app = createTestApp();
			const res = await app.request(
				new Request("http://localhost/api/sandbox/llm/v1/embeddings", {
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						Authorization: "Bearer valid-sandbox-token",
					},
					body: JSON.stringify({ model: "text-embedding-3-small", input: "test" }),
				}),
				undefined,
				testEnv,
			);
			expect(res.status).not.toBe(400);
		});

		it("allows /v1/models", async () => {
			mockFetch.mockResolvedValueOnce(new Response("{}", { status: 200 }));
			const app = createTestApp();
			const res = await app.request(
				new Request("http://localhost/api/sandbox/llm/v1/models", {
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						Authorization: "Bearer valid-sandbox-token",
					},
					body: JSON.stringify({}),
				}),
				undefined,
				testEnv,
			);
			expect(res.status).not.toBe(400);
		});

		it("blocks /v2/admin — unlisted path returns 400", async () => {
			const app = createTestApp();
			const res = await app.request(
				new Request("http://localhost/api/sandbox/llm/v2/admin", {
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						Authorization: "Bearer valid-sandbox-token",
					},
					body: JSON.stringify({}),
				}),
				undefined,
				testEnv,
			);
			expect(res.status).toBe(400);
			const body = (await res.json()) as { error: string };
			expect(body.error).toContain("Disallowed");
		});

		it("blocks path traversal /v1/../admin — normalized to /admin and rejected", async () => {
			const app = createTestApp();
			const res = await app.request(
				new Request("http://localhost/api/sandbox/llm/v1/../admin", {
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						Authorization: "Bearer valid-sandbox-token",
					},
					body: JSON.stringify({}),
				}),
				undefined,
				testEnv,
			);
			expect(res.status).toBe(400);
		});

		it("blocks empty path suffix — returns 400", async () => {
			const app = createTestApp();
			const res = await app.request(
				new Request("http://localhost/api/sandbox/llm", {
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						Authorization: "Bearer valid-sandbox-token",
					},
					body: JSON.stringify({}),
				}),
				undefined,
				testEnv,
			);
			expect(res.status).toBe(400);
		});
	});
});
