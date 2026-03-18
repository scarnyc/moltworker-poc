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

const testEnv = {
	OPENAI_API_KEY: "sk-test-openai-key-123456",
	AI_GATEWAY_URL: "https://gateway.ai.cloudflare.com/v1/acct/gw",
	SANDBOX_AUTH_TOKEN: "valid-sandbox-token",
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
});
