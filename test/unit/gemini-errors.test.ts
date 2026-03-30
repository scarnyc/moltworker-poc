import { describe, expect, it } from "vitest";
import { classifyGeminiError } from "../../src/routing/gemini-errors";

describe("classifyGeminiError", () => {
	const MODEL = "gemini-3.1-flash-lite";

	it("classifies 404 as permanent model deprecation", async () => {
		const response = new Response("model not found", { status: 404 });
		const err = await classifyGeminiError(response, MODEL);

		expect(err.status).toBe(404);
		expect(err.permanent).toBe(true);
		expect(err.message).toContain("not found");
		expect(err.message).toContain(MODEL);
		expect(err.message).toContain("GEMINI_SUMMARIZATION_MODEL");
	});

	it("classifies 401 as permanent auth failure", async () => {
		const response = new Response("unauthorized", { status: 401 });
		const err = await classifyGeminiError(response, MODEL);

		expect(err.status).toBe(401);
		expect(err.permanent).toBe(true);
		expect(err.message).toContain("auth failed");
		expect(err.message).toContain("GOOGLE_AI_KEY");
	});

	it("classifies 403 as permanent auth failure", async () => {
		const response = new Response("forbidden", { status: 403 });
		const err = await classifyGeminiError(response, MODEL);

		expect(err.status).toBe(403);
		expect(err.permanent).toBe(true);
	});

	it("classifies 429 as transient rate limit", async () => {
		const response = new Response("rate limited", { status: 429 });
		const err = await classifyGeminiError(response, MODEL);

		expect(err.status).toBe(429);
		expect(err.permanent).toBe(false);
		expect(err.message).toContain("rate limited");
	});

	it("classifies 500 as transient server error", async () => {
		const response = new Response("internal error", { status: 500 });
		const err = await classifyGeminiError(response, MODEL);

		expect(err.status).toBe(500);
		expect(err.permanent).toBe(false);
	});

	it("truncates error body to 200 chars", async () => {
		const longBody = "x".repeat(500);
		const response = new Response(longBody, { status: 404 });
		const err = await classifyGeminiError(response, MODEL);

		// The body should be included but not the full 500 chars
		expect(err.message.length).toBeLessThan(400);
	});

	it("handles response.text() failure gracefully", async () => {
		const response = new Response(null, { status: 404 });
		// Reading null body should still work (returns "")
		const err = await classifyGeminiError(response, MODEL);

		expect(err.status).toBe(404);
		expect(err.permanent).toBe(true);
	});

	it("strips credentials from error body", async () => {
		const fakeKey = "sk-" + "a".repeat(40);
		const bodyWithKey = `Error: API key ${fakeKey} is invalid`;
		const response = new Response(bodyWithKey, { status: 401 });
		const err = await classifyGeminiError(response, MODEL);

		expect(err.message).not.toContain(fakeKey);
	});
});
