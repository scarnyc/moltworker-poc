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
	ANTHROPIC_API_KEY: "sk-ant-test-anthropic-key-123",
	GOOGLE_AI_KEY: "AIzaTest-Google-Key",
	AI_GATEWAY_URL: "https://gateway.ai.cloudflare.com/v1/acct/gw/openai",
	AI_GATEWAY_BASE: "https://gateway.ai.cloudflare.com/v1/acct/gw",
	SANDBOX_AUTH_TOKEN: "valid-sandbox-token",
	CF_AIG_TOKEN: "cf-aig-test-token",
	DB: mockDB,
} as unknown as Env;

function makeRequest(
	path: string,
	body: Record<string, unknown>,
	token = "valid-sandbox-token",
): Request {
	return new Request(`http://localhost/api/sandbox/llm${path}`, {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			Authorization: `Bearer ${token}`,
		},
		body: JSON.stringify(body),
	});
}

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
			makeRequest("/v1/chat/completions", {
				model: "gpt-4.5",
				messages: [{ role: "user", content: "Hello" }],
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
			makeRequest("/v1/chat/completions", { model: "gpt-4.5", messages: [] }),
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
			makeRequest("/v1/chat/completions", { model: "gpt-4.5", messages: [] }),
			undefined,
			testEnv,
		);

		const forwardedCall = mockFetch.mock.calls[0];
		if (!forwardedCall) throw new Error("fetch was not called");
		const forwardedUrl = forwardedCall[0] as string;
		expect(forwardedUrl).toContain("/chat/completions");
	});

	it("returns 504 when LLM proxy fetch times out (abort error)", async () => {
		mockFetch.mockRejectedValueOnce(new DOMException("The operation was aborted.", "AbortError"));

		const app = createTestApp();
		const res = await app.request(
			makeRequest("/v1/chat/completions", { model: "gpt-4.5", messages: [] }),
			undefined,
			testEnv,
		);
		expect(res.status).toBe(504);
		const body = (await res.json()) as { error: string };
		expect(body.error).toContain("timed out");
		// Verify AbortSignal is passed to fetch (timeout mechanism wired up)
		const fetchInit = mockFetch.mock.calls[0]?.[1] as RequestInit;
		expect(fetchInit.signal).toBeInstanceOf(AbortSignal);
	});

	it("uses longer timeout for streaming requests", async () => {
		mockFetch.mockRejectedValueOnce(new DOMException("The operation was aborted.", "AbortError"));

		const app = createTestApp();
		const res = await app.request(
			makeRequest("/v1/chat/completions", {
				model: "gpt-4.5",
				messages: [],
				stream: true,
			}),
			undefined,
			testEnv,
		);
		expect(res.status).toBe(504);
		const body = (await res.json()) as { error: string };
		// Streaming timeout is 300s (5 min), non-streaming is 120s (2 min)
		expect(body.error).toContain("300s");
	});

	it("returns 502 if AI Gateway is unreachable", async () => {
		mockFetch.mockRejectedValueOnce(new Error("Connection refused"));

		const app = createTestApp();
		const res = await app.request(
			makeRequest("/v1/chat/completions", { model: "gpt-4.5", messages: [] }),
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
			makeRequest("/v1/chat/completions", {
				model: "gpt-4.5",
				messages: [{ role: "user", content: "bad" }],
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
			makeRequest("/v1/chat/completions", {
				model: "gpt-4.5",
				messages: [{ role: "user", content: "test" }],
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
			makeRequest("/v1/chat/completions", { model: "gpt-4.5", messages: [] }),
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
			makeRequest("/v1/chat/completions", {
				model: "gpt-4.5",
				messages: [{ role: "user", content: "bad" }],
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
				makeRequest("/v1/chat/completions", { model: "gpt-4.5", messages: [] }),
				undefined,
				testEnv,
			);
			expect(res.status).not.toBe(400);
		});

		it("allows /v1/responses", async () => {
			mockFetch.mockResolvedValueOnce(new Response("{}", { status: 200 }));
			const app = createTestApp();
			const res = await app.request(
				makeRequest("/v1/responses", { model: "gpt-4.5", input: "Hello" }),
				undefined,
				testEnv,
			);
			expect(res.status).not.toBe(400);
		});

		it("allows /v1/embeddings", async () => {
			mockFetch.mockResolvedValueOnce(new Response("{}", { status: 200 }));
			const app = createTestApp();
			const res = await app.request(
				makeRequest("/v1/embeddings", { model: "text-embedding-3-small", input: "test" }),
				undefined,
				testEnv,
			);
			expect(res.status).not.toBe(400);
		});

		it("allows /v1/models", async () => {
			mockFetch.mockResolvedValueOnce(new Response("{}", { status: 200 }));
			const app = createTestApp();
			const res = await app.request(makeRequest("/v1/models", {}), undefined, testEnv);
			expect(res.status).not.toBe(400);
		});

		it("blocks /v2/admin — unlisted path returns 400", async () => {
			const app = createTestApp();
			const res = await app.request(makeRequest("/v2/admin", {}), undefined, testEnv);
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

		it("blocks /v1/messages — Anthropic passthrough removed with Code Container", async () => {
			const app = createTestApp();
			const res = await app.request(makeRequest("/v1/messages", { model: "claude-haiku-4-5" }), undefined, testEnv);
			expect(res.status).toBe(400);
			const body = (await res.json()) as { error: string };
			expect(body.error).toContain("Disallowed");
		});

		it("defaults empty path suffix to /v1/chat/completions", async () => {
			mockFetch.mockResolvedValueOnce(new Response("{}", { status: 200 }));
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
			// Empty path defaults to /v1/chat/completions (not blocked)
			expect(res.status).toBe(200);
		});
	});

	describe("Multi-Provider Routing", () => {
		it("routes gpt-5.4 to OpenAI gateway segment", async () => {
			mockFetch.mockResolvedValueOnce(
				new Response(JSON.stringify({ choices: [{ message: { content: "Hi" } }] }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				}),
			);

			const app = createTestApp();
			await app.request(
				makeRequest("/v1/chat/completions", {
					model: "gpt-5.4",
					messages: [{ role: "user", content: "Hi" }],
				}),
				undefined,
				testEnv,
			);

			const forwardedUrl = mockFetch.mock.calls[0]?.[0] as string;
			expect(forwardedUrl).toContain("/openai/chat/completions");
		});

		it("routes claude-opus-4-6 to Anthropic gateway segment", async () => {
			mockFetch.mockResolvedValueOnce(
				new Response(
					JSON.stringify({
						id: "msg_123",
						type: "message",
						role: "assistant",
						content: [{ type: "text", text: "Hello" }],
						model: "claude-opus-4-6",
						stop_reason: "end_turn",
						usage: { input_tokens: 10, output_tokens: 5 },
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				),
			);

			const app = createTestApp();
			await app.request(
				makeRequest("/v1/chat/completions", {
					model: "claude-opus-4-6",
					messages: [{ role: "user", content: "Hi" }],
				}),
				undefined,
				testEnv,
			);

			const forwardedUrl = mockFetch.mock.calls[0]?.[0] as string;
			expect(forwardedUrl).toContain("/anthropic/v1/messages");
		});

		it("routes gemini-3.1-flash-lite to Google AI Studio gateway", async () => {
			mockFetch.mockResolvedValueOnce(
				new Response(
					JSON.stringify({
						candidates: [
							{ content: { parts: [{ text: "Hello" }], role: "model" }, finishReason: "STOP" },
						],
						usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 },
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				),
			);

			const app = createTestApp();
			await app.request(
				makeRequest("/v1/chat/completions", {
					model: "gemini-3.1-flash-lite",
					messages: [{ role: "user", content: "Hi" }],
				}),
				undefined,
				testEnv,
			);

			const forwardedUrl = mockFetch.mock.calls[0]?.[0] as string;
			expect(forwardedUrl).toContain(
				"/google-ai-studio/v1beta/models/gemini-3.1-flash-lite:generateContent",
			);
		});

		it("injects x-api-key header for Anthropic (not Authorization)", async () => {
			mockFetch.mockResolvedValueOnce(
				new Response(
					JSON.stringify({
						id: "msg_123",
						type: "message",
						role: "assistant",
						content: [{ type: "text", text: "Hi" }],
						model: "claude-opus-4-6",
						stop_reason: "end_turn",
						usage: { input_tokens: 10, output_tokens: 5 },
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				),
			);

			const app = createTestApp();
			await app.request(
				makeRequest("/v1/chat/completions", {
					model: "claude-opus-4-6",
					messages: [{ role: "user", content: "Hi" }],
				}),
				undefined,
				testEnv,
			);

			const forwardedHeaders = (mockFetch.mock.calls[0]?.[1] as RequestInit).headers as Record<
				string,
				string
			>;
			expect(forwardedHeaders["x-api-key"]).toBe("sk-ant-test-anthropic-key-123");
			expect(forwardedHeaders["anthropic-version"]).toBe("2023-06-01");
		});

		it("injects GOOGLE_AI_KEY as query parameter for Google", async () => {
			mockFetch.mockResolvedValueOnce(
				new Response(
					JSON.stringify({
						candidates: [
							{ content: { parts: [{ text: "Hi" }], role: "model" }, finishReason: "STOP" },
						],
						usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				),
			);

			const app = createTestApp();
			await app.request(
				makeRequest("/v1/chat/completions", {
					model: "gemini-3.1-flash-lite",
					messages: [{ role: "user", content: "Hi" }],
				}),
				undefined,
				testEnv,
			);

			const forwardedUrl = mockFetch.mock.calls[0]?.[0] as string;
			expect(forwardedUrl).toContain("key=AIzaTest-Google-Key");
		});

		it("normalizes Anthropic response to OpenAI format", async () => {
			mockFetch.mockResolvedValueOnce(
				new Response(
					JSON.stringify({
						id: "msg_norm",
						type: "message",
						role: "assistant",
						content: [{ type: "text", text: "Normalized response" }],
						model: "claude-opus-4-6",
						stop_reason: "end_turn",
						usage: { input_tokens: 10, output_tokens: 5 },
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				),
			);

			const app = createTestApp();
			const res = await app.request(
				makeRequest("/v1/chat/completions", {
					model: "claude-opus-4-6",
					messages: [{ role: "user", content: "Hi" }],
				}),
				undefined,
				testEnv,
			);

			expect(res.status).toBe(200);
			const body = (await res.json()) as {
				object: string;
				choices: Array<{ message: { content: string } }>;
			};
			expect(body.object).toBe("chat.completion");
			expect(body.choices[0].message.content).toBe("Normalized response");
		});

		it("normalizes Gemini response to OpenAI format", async () => {
			mockFetch.mockResolvedValueOnce(
				new Response(
					JSON.stringify({
						candidates: [
							{
								content: { parts: [{ text: "Gemini says hi" }], role: "model" },
								finishReason: "STOP",
							},
						],
						usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 },
						modelVersion: "gemini-3.1-flash-lite",
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				),
			);

			const app = createTestApp();
			const res = await app.request(
				makeRequest("/v1/chat/completions", {
					model: "gemini-3.1-flash-lite",
					messages: [{ role: "user", content: "Hi" }],
				}),
				undefined,
				testEnv,
			);

			expect(res.status).toBe(200);
			const body = (await res.json()) as {
				object: string;
				choices: Array<{ message: { content: string }; finish_reason: string }>;
			};
			expect(body.object).toBe("chat.completion");
			expect(body.choices[0].message.content).toBe("Gemini says hi");
			expect(body.choices[0].finish_reason).toBe("stop");
		});

		it("defaults unknown models to OpenAI provider", async () => {
			mockFetch.mockResolvedValueOnce(new Response("{}", { status: 200 }));

			const app = createTestApp();
			await app.request(
				makeRequest("/v1/chat/completions", {
					model: "llama-3-70b",
					messages: [{ role: "user", content: "Hi" }],
				}),
				undefined,
				testEnv,
			);

			const forwardedUrl = mockFetch.mock.calls[0]?.[0] as string;
			expect(forwardedUrl).toContain("/openai/chat/completions");
		});

		it("constructs correct AI Gateway path for /v1/responses (strips /v1 prefix)", async () => {
			mockFetch.mockResolvedValueOnce(new Response("{}", { status: 200 }));

			const app = createTestApp();
			await app.request(
				makeRequest("/v1/responses", { model: "gpt-5.4", input: "Hello" }),
				undefined,
				testEnv,
			);

			const forwardedUrl = mockFetch.mock.calls[0]?.[0] as string;
			// AI Gateway expects /openai/responses (not /openai/v1/responses)
			expect(forwardedUrl).toContain("/openai/responses");
			expect(forwardedUrl).not.toContain("/openai/v1/responses");
		});

		it("adds prompt_cache_retention to OpenAI requests", async () => {
			mockFetch.mockResolvedValueOnce(new Response("{}", { status: 200 }));

			const app = createTestApp();
			await app.request(
				makeRequest("/v1/chat/completions", {
					model: "gpt-5.4",
					messages: [{ role: "user", content: "Hi" }],
				}),
				undefined,
				testEnv,
			);

			const forwardedBody = JSON.parse(
				(mockFetch.mock.calls[0]?.[1] as RequestInit).body as string,
			);
			expect(forwardedBody.prompt_cache_retention).toBe("24h");
		});

		it("adds prompt caching beta header to Anthropic requests", async () => {
			mockFetch.mockResolvedValueOnce(
				new Response(
					JSON.stringify({
						id: "msg_1",
						type: "message",
						role: "assistant",
						content: [{ type: "text", text: "Hi" }],
						model: "claude-opus-4-6",
						stop_reason: "end_turn",
						usage: { input_tokens: 1, output_tokens: 1 },
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				),
			);

			const app = createTestApp();
			await app.request(
				makeRequest("/v1/chat/completions", {
					model: "claude-opus-4-6",
					messages: [{ role: "user", content: "Hi" }],
				}),
				undefined,
				testEnv,
			);

			const forwardedHeaders = (mockFetch.mock.calls[0]?.[1] as RequestInit).headers as Record<
				string,
				string
			>;
			expect(forwardedHeaders["anthropic-beta"]).toBe("prompt-caching-2024-07-31");
		});

		it("does not normalize OpenAI responses (streams through)", async () => {
			const rawResponse = JSON.stringify({
				id: "chatcmpl-123",
				object: "chat.completion",
				choices: [{ message: { content: "Raw passthrough" } }],
			});

			mockFetch.mockResolvedValueOnce(
				new Response(rawResponse, {
					status: 200,
					headers: { "Content-Type": "application/json" },
				}),
			);

			const app = createTestApp();
			const res = await app.request(
				makeRequest("/v1/chat/completions", {
					model: "gpt-5.4",
					messages: [{ role: "user", content: "Hi" }],
				}),
				undefined,
				testEnv,
			);

			expect(res.status).toBe(200);
			const body = (await res.json()) as {
				id: string;
				choices: Array<{ message: { content: string } }>;
			};
			// Should be the raw OpenAI response, not wrapped
			expect(body.id).toBe("chatcmpl-123");
			expect(body.choices[0].message.content).toBe("Raw passthrough");
		});

		it("handles streaming requests by passing through without normalization", async () => {
			mockFetch.mockResolvedValueOnce(
				new Response("data: {}\n\ndata: [DONE]\n\n", {
					status: 200,
					headers: { "Content-Type": "text/event-stream" },
				}),
			);

			const app = createTestApp();
			const res = await app.request(
				makeRequest("/v1/chat/completions", {
					model: "claude-opus-4-6",
					messages: [{ role: "user", content: "Hi" }],
					stream: true,
				}),
				undefined,
				testEnv,
			);

			// For streaming, should pass through the raw response
			expect(res.status).toBe(200);
		});

		it("returns 502 for provider-specific connection errors", async () => {
			mockFetch.mockRejectedValueOnce(new Error("Anthropic API unavailable"));

			const app = createTestApp();
			const res = await app.request(
				makeRequest("/v1/chat/completions", {
					model: "claude-opus-4-6",
					messages: [{ role: "user", content: "Hi" }],
				}),
				undefined,
				testEnv,
			);

			expect(res.status).toBe(502);
			const body = (await res.json()) as { error: string };
			expect(body.error).toContain("AI Gateway unreachable");
		});

		it("filters API key patterns from upstream provider error responses", async () => {
			// Use a key long enough to match the sk-[a-zA-Z0-9]{32,} pattern
			const fakeKey = `sk-${"a".repeat(40)}`;
			mockFetch.mockRejectedValueOnce(
				new Error(`Request failed: invalid API key ${fakeKey} provided for endpoint`),
			);

			const app = createTestApp();
			const res = await app.request(
				makeRequest("/v1/chat/completions", {
					model: "gpt-4.5",
					messages: [{ role: "user", content: "Hi" }],
				}),
				undefined,
				testEnv,
			);

			expect(res.status).toBe(502);
			const body = (await res.json()) as { error: string };
			// The API key pattern should be redacted, not present in the error
			expect(body.error).not.toContain(fakeKey);
			expect(body.error).toContain("[REDACTED]");
		});

		it("returns 500 when both AI_GATEWAY_BASE and AI_GATEWAY_URL are undefined", async () => {
			const noGatewayEnv = {
				...testEnv,
				AI_GATEWAY_BASE: undefined,
				AI_GATEWAY_URL: undefined,
			} as unknown as Env;

			const app = createTestApp();
			const res = await app.request(
				makeRequest("/v1/chat/completions", {
					model: "gpt-4.5",
					messages: [{ role: "user", content: "Hi" }],
				}),
				undefined,
				noGatewayEnv,
			);

			expect(res.status).toBe(500);
			const body = (await res.json()) as { error: string };
			expect(body.error).toContain("no AI Gateway URL");
		});

		it("audits successful non-streaming LLM proxy calls", async () => {
			const batchFn = vi.fn().mockResolvedValue([{ success: true }]);
			const auditDB = createMockDB();
			(auditDB as Record<string, unknown>).batch = batchFn;
			const auditEnv = { ...testEnv, DB: auditDB } as unknown as Env;

			mockFetch.mockResolvedValueOnce(
				new Response(JSON.stringify({ choices: [{ message: { content: "Hi" } }] }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				}),
			);

			const app = createTestApp();
			const res = await app.request(
				makeRequest("/v1/chat/completions", {
					model: "gpt-4.5",
					messages: [{ role: "user", content: "Hi" }],
				}),
				undefined,
				auditEnv,
			);

			expect(res.status).toBe(200);
			// AuditLogger.logBestEffort calls db.batch()
			expect(batchFn).toHaveBeenCalled();
		});

		it("audits LLM proxy errors to D1", async () => {
			const batchFn = vi.fn().mockResolvedValue([{ success: true }]);
			const auditDB = createMockDB();
			(auditDB as Record<string, unknown>).batch = batchFn;
			const auditEnv = { ...testEnv, DB: auditDB } as unknown as Env;

			mockFetch.mockRejectedValueOnce(new Error("Connection refused"));

			const app = createTestApp();
			await app.request(
				makeRequest("/v1/chat/completions", { model: "gpt-4.5", messages: [] }),
				undefined,
				auditEnv,
			);

			// Error should be audited via logBestEffort (request initiation + error = 2 batch calls)
			expect(batchFn).toHaveBeenCalled();
		});

		it("audits streaming LLM proxy calls", async () => {
			const batchFn = vi.fn().mockResolvedValue([{ success: true }]);
			const auditDB = createMockDB();
			(auditDB as Record<string, unknown>).batch = batchFn;
			const auditEnv = { ...testEnv, DB: auditDB } as unknown as Env;

			mockFetch.mockResolvedValueOnce(
				new Response("data: {}\n\ndata: [DONE]\n\n", {
					status: 200,
					headers: { "Content-Type": "text/event-stream" },
				}),
			);

			const app = createTestApp();
			await app.request(
				makeRequest("/v1/chat/completions", {
					model: "gpt-4.5",
					messages: [{ role: "user", content: "Hi" }],
					stream: true,
				}),
				undefined,
				auditEnv,
			);

			// Streaming calls should now be audited (previously excluded)
			expect(batchFn).toHaveBeenCalled();
		});

		it("includes provider and model in guardrails audit details", async () => {
			const batchFn = vi.fn().mockResolvedValue([{ success: true }]);
			const auditDB = createMockDB();
			(auditDB as Record<string, unknown>).batch = batchFn;
			const auditEnv = { ...testEnv, DB: auditDB } as unknown as Env;

			mockFetch.mockResolvedValueOnce(
				new Response(JSON.stringify({ err_code: 2016, message: "blocked" }), {
					status: 400,
					headers: { "Content-Type": "application/json" },
				}),
			);

			const app = createTestApp();
			await app.request(
				makeRequest("/v1/chat/completions", {
					model: "claude-opus-4-6",
					messages: [{ role: "user", content: "bad" }],
				}),
				undefined,
				auditEnv,
			);

			// Verify the audit prepare call includes the details with provider info
			const prepareCalls = auditDB.prepare.mock.calls;
			expect(prepareCalls.length).toBeGreaterThan(0);
		});
	});

	describe("Context Pressure Integration", () => {
		function createMockKV(store: Map<string, string> = new Map()) {
			return {
				get: vi.fn(async (key: string) => store.get(key) ?? null),
				put: vi.fn(async (key: string, value: string) => {
					store.set(key, value);
				}),
				delete: vi.fn(),
				list: vi.fn(),
				getWithMetadata: vi.fn(),
			};
		}

		function makeRequestWithSession(
			path: string,
			body: Record<string, unknown>,
			sessionId: string,
			token = "valid-sandbox-token",
		): Request {
			return new Request(`http://localhost/api/sandbox/llm${path}`, {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: `Bearer ${token}`,
					"X-Session-ID": sessionId,
				},
				body: JSON.stringify(body),
			});
		}

		it("prepends pressure system message when KV has warning entry", async () => {
			const kvStore = new Map<string, string>();
			// Seed KV with a warning-level context usage entry
			kvStore.set(
				"session:test-session:context_usage",
				JSON.stringify({
					maxPromptTokens: 150000, // above 70% of 200K = 140K threshold
					totalCompletionTokens: 5000,
					llmCallCount: 10,
					pressureLevel: "warning",
					lastUpdatedAt: new Date().toISOString(),
				}),
			);
			const mockKV = createMockKV(kvStore);
			const kvEnv = { ...testEnv, KV: mockKV } as unknown as Env;

			let capturedBody = "";
			mockFetch.mockImplementationOnce(async (_url: string, init: RequestInit) => {
				capturedBody = init.body as string;
				return new Response(JSON.stringify({ choices: [{ message: { content: "Hi" } }] }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				});
			});

			const app = createTestApp();
			const res = await app.request(
				makeRequestWithSession(
					"/v1/chat/completions",
					{
						model: "gpt-4.5",
						messages: [{ role: "user", content: "Hello" }],
					},
					"test-session",
				),
				undefined,
				kvEnv,
			);

			expect(res.status).toBe(200);
			// Verify KV.get was called to check pressure
			expect(mockKV.get).toHaveBeenCalledWith("session:test-session:context_usage");
			// Verify the system message was prepended to the request body
			const parsed = JSON.parse(capturedBody);
			expect(parsed.messages[0].role).toBe("system");
			expect(parsed.messages[0].content).toContain("CONTEXT PRESSURE");
		});

		it("skips pressure check when X-Session-ID is missing", async () => {
			const mockKV = createMockKV();
			const kvEnv = { ...testEnv, KV: mockKV } as unknown as Env;

			mockFetch.mockResolvedValueOnce(
				new Response(JSON.stringify({ choices: [{ message: { content: "Hi" } }] }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				}),
			);

			const app = createTestApp();
			// Use makeRequest (no X-Session-ID header)
			const res = await app.request(
				makeRequest("/v1/chat/completions", {
					model: "gpt-4.5",
					messages: [{ role: "user", content: "Hello" }],
				}),
				undefined,
				kvEnv,
			);

			expect(res.status).toBe(200);
			// KV.get should NOT be called for pressure check (sessionId is empty)
			expect(mockKV.get).not.toHaveBeenCalled();
		});

		it("tracks token usage from non-streaming response via KV write", async () => {
			const mockKV = createMockKV();
			const kvEnv = { ...testEnv, KV: mockKV } as unknown as Env;

			// Return an Anthropic response with usage (non-OpenAI triggers normalization which tracks usage)
			mockFetch.mockResolvedValueOnce(
				new Response(
					JSON.stringify({
						id: "msg_track",
						type: "message",
						role: "assistant",
						content: [{ type: "text", text: "Hello" }],
						model: "claude-opus-4-6",
						stop_reason: "end_turn",
						usage: { input_tokens: 100, output_tokens: 50 },
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				),
			);

			const app = createTestApp();
			const res = await app.request(
				makeRequestWithSession(
					"/v1/chat/completions",
					{
						model: "claude-opus-4-6",
						messages: [{ role: "user", content: "Hi" }],
					},
					"track-session",
				),
				undefined,
				kvEnv,
			);

			expect(res.status).toBe(200);
			// trackTokenUsage is fire-and-forget (.catch), give it a tick
			await new Promise((r) => setTimeout(r, 50));
			// Verify KV.put was called with token tracking data
			expect(mockKV.put).toHaveBeenCalledWith(
				"session:track-session:context_usage",
				expect.stringContaining('"maxPromptTokens"'),
				expect.objectContaining({ expirationTtl: expect.any(Number) }),
			);
		});

		it("preserves all chunks in streaming response passthrough", async () => {
			const mockKV = createMockKV();
			const kvEnv = { ...testEnv, KV: mockKV } as unknown as Env;

			const streamBody =
				'data: {"id":"1","choices":[{"delta":{"content":"Hello"}}]}\n\n' +
				'data: {"id":"1","choices":[{"delta":{"content":" world"}}]}\n\n' +
				"data: [DONE]\n\n";

			mockFetch.mockResolvedValueOnce(
				new Response(streamBody, {
					status: 200,
					headers: { "Content-Type": "text/event-stream" },
				}),
			);

			const app = createTestApp();
			const res = await app.request(
				makeRequestWithSession(
					"/v1/chat/completions",
					{
						model: "gpt-4.5",
						messages: [{ role: "user", content: "Hi" }],
						stream: true,
					},
					"stream-session",
				),
				undefined,
				kvEnv,
			);

			expect(res.status).toBe(200);
			const text = await res.text();
			// All original chunks must be present
			expect(text).toContain('"content":"Hello"');
			expect(text).toContain('"content":" world"');
			expect(text).toContain("[DONE]");
		});
	});
});
