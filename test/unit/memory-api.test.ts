import { env } from "cloudflare:test";
import { Hono } from "hono";
import { beforeEach, describe, expect, it } from "vitest";
import { handleMemoryObserve, handleMemorySearch } from "../../src/handlers/memory-api";
import { indexEntry } from "../../src/memory/indexer";
import type { Env } from "../../src/types";

// Helper to clear memory tables between tests
async function clearMemoryTables(): Promise<void> {
	await env.DB.prepare("DELETE FROM memory_entries").run();
	await env.DB.prepare(
		"UPDATE memory_stats SET entry_count = 0, total_bytes = 0 WHERE source IN ('openclaw', 'claude-code')",
	).run();
}

// ---------------------------------------------------------------------------
// Test app setup — mirrors worker.ts admin route structure
// ---------------------------------------------------------------------------
function createTestApp() {
	const app = new Hono<{ Bindings: Env }>();

	// Simplified admin auth for testing (skip JWT, just check bearer token)
	app.use("/api/admin/*", async (c, next) => {
		const auth = c.req.header("Authorization");
		if (auth !== "Bearer test-admin-key") {
			return c.json({ error: "Unauthorized" }, 401);
		}
		c.set("requestId" as never, "test-request-id");
		await next();
	});

	app.post("/api/admin/memory/observe", handleMemoryObserve);
	app.get("/api/admin/memory/search", handleMemorySearch);

	return app;
}

describe("Memory API", () => {
	let app: ReturnType<typeof createTestApp>;

	beforeEach(async () => {
		app = createTestApp();
		await clearMemoryTables();
	});

	describe("POST /api/admin/memory/observe", () => {
		it("creates a memory entry with valid input", async () => {
			const res = await app.request(
				"/api/admin/memory/observe",
				{
					method: "POST",
					headers: {
						Authorization: "Bearer test-admin-key",
						"Content-Type": "application/json",
					},
					body: JSON.stringify({
						title: "Test Observation",
						content: "This is a test memory observation from Claude Code.",
					}),
				},
				env,
			);

			expect(res.status).toBe(201);
			const body = await res.json();
			expect(body.id).toBeTruthy();
			expect(body.status).toBe("indexed");
		});

		it("returns 400 for invalid body", async () => {
			const res = await app.request(
				"/api/admin/memory/observe",
				{
					method: "POST",
					headers: {
						Authorization: "Bearer test-admin-key",
						"Content-Type": "application/json",
					},
					body: JSON.stringify({ title: "" }), // empty title
				},
				env,
			);

			expect(res.status).toBe(400);
		});

		it("returns 400 for malformed JSON body", async () => {
			const res = await app.request(
				"/api/admin/memory/observe",
				{
					method: "POST",
					headers: {
						Authorization: "Bearer test-admin-key",
						"Content-Type": "application/json",
					},
					body: "not valid json{{{",
				},
				env,
			);

			expect(res.status).toBe(400);
		});

		it("returns 401 without auth", async () => {
			const res = await app.request(
				"/api/admin/memory/observe",
				{
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ title: "Test", content: "Test" }),
				},
				env,
			);

			expect(res.status).toBe(401);
		});

		it("returns 409 for duplicate content", async () => {
			const payload = {
				title: "Dup Test",
				content: "Exactly the same content for duplicate detection.",
			};

			await app.request(
				"/api/admin/memory/observe",
				{
					method: "POST",
					headers: {
						Authorization: "Bearer test-admin-key",
						"Content-Type": "application/json",
					},
					body: JSON.stringify(payload),
				},
				env,
			);

			const res = await app.request(
				"/api/admin/memory/observe",
				{
					method: "POST",
					headers: {
						Authorization: "Bearer test-admin-key",
						"Content-Type": "application/json",
					},
					body: JSON.stringify(payload),
				},
				env,
			);

			expect(res.status).toBe(409);
		});

		it("returns 413 for oversized content", async () => {
			const res = await app.request(
				"/api/admin/memory/observe",
				{
					method: "POST",
					headers: {
						Authorization: "Bearer test-admin-key",
						"Content-Type": "application/json",
					},
					body: JSON.stringify({
						title: "Big Entry",
						content: "x".repeat(300 * 1024),
					}),
				},
				env,
			);

			expect(res.status).toBe(413);
		});

		it("defaults source to claude-code", async () => {
			const res = await app.request(
				"/api/admin/memory/observe",
				{
					method: "POST",
					headers: {
						Authorization: "Bearer test-admin-key",
						"Content-Type": "application/json",
					},
					body: JSON.stringify({
						title: "Source Default Test",
						content: "Check the default source value.",
					}),
				},
				env,
			);

			expect(res.status).toBe(201);
			const body = await res.json();
			const row = await env.DB.prepare("SELECT source FROM memory_entries WHERE id = ?")
				.bind(body.id)
				.first<{ source: string }>();
			expect(row?.source).toBe("claude-code");
		});
	});

	describe("GET /api/admin/memory/search", () => {
		it("searches memory entries", async () => {
			await indexEntry(env.DB, {
				source: "openclaw",
				title: "API Search Test",
				content: "Content for testing the memory API search endpoint.",
				filePath: null,
				sourceModified: null,
			});

			const res = await app.request(
				"/api/admin/memory/search?query=API+search+test",
				{
					headers: { Authorization: "Bearer test-admin-key" },
				},
				env,
			);

			expect(res.status).toBe(200);
			const body = await res.json();
			expect(body.results).toBeDefined();
			expect(body.results.length).toBeGreaterThanOrEqual(1);
		});

		it("returns 400 for missing query", async () => {
			const res = await app.request(
				"/api/admin/memory/search",
				{
					headers: { Authorization: "Bearer test-admin-key" },
				},
				env,
			);

			expect(res.status).toBe(400);
		});

		it("returns 401 without auth", async () => {
			const res = await app.request("/api/admin/memory/search?query=test", {}, env);
			expect(res.status).toBe(401);
		});

		it("filters by source", async () => {
			await indexEntry(env.DB, {
				source: "openclaw",
				title: "OC Source Filter",
				content: "OpenClaw entry for source filter test in API.",
				filePath: null,
				sourceModified: null,
			});
			await indexEntry(env.DB, {
				source: "claude-code",
				title: "CC Source Filter",
				content: "Claude Code entry for source filter test in API.",
				filePath: null,
				sourceModified: null,
			});

			const res = await app.request(
				"/api/admin/memory/search?query=source+filter+test&source=openclaw",
				{
					headers: { Authorization: "Bearer test-admin-key" },
				},
				env,
			);

			expect(res.status).toBe(200);
			const body = await res.json();
			for (const result of body.results) {
				expect(result.source).toBe("openclaw");
			}
		});

		it("respects limit parameter", async () => {
			for (let i = 0; i < 5; i++) {
				await indexEntry(env.DB, {
					source: "openclaw",
					title: `API Limit Test ${i}`,
					content: `Content for API limit testing entry ${i} about memory endpoints.`,
					filePath: null,
					sourceModified: null,
				});
			}

			const res = await app.request(
				"/api/admin/memory/search?query=API+limit+testing&limit=2",
				{
					headers: { Authorization: "Bearer test-admin-key" },
				},
				env,
			);

			expect(res.status).toBe(200);
			const body = await res.json();
			expect(body.results.length).toBeLessThanOrEqual(2);
		});
	});
});
