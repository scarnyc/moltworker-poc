import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import { handleChannelLink } from "../../src/handlers/channel-link";
import type { Env } from "../../src/types";

function makeKv(nonceValue: string | null = null) {
	return {
		get: vi.fn().mockResolvedValue(nonceValue),
		put: vi.fn().mockResolvedValue(undefined),
		delete: vi.fn().mockResolvedValue(undefined),
	};
}

function makeDb() {
	return {
		prepare: vi.fn().mockReturnValue({
			bind: vi.fn().mockReturnValue({
				run: vi.fn().mockResolvedValue({ meta: { changes: 1 } }),
				first: vi.fn().mockResolvedValue(null),
			}),
			first: vi.fn().mockResolvedValue(null),
		}),
		batch: vi.fn().mockResolvedValue([{ meta: { changes: 1 } }]),
	};
}

function createApp(kv: ReturnType<typeof makeKv>, db: ReturnType<typeof makeDb>, userId: string | null = "test@example.com") {
	const app = new Hono<{ Bindings: Env }>();
	// Simulate jwtValidationMiddleware setting userId
	if (userId) {
		app.use("*", async (c, next) => {
			c.set("userId", userId);
			await next();
		});
	}
	app.get("/auth/channel-link", (c) => handleChannelLink(c));

	const env = {
		DB: db,
		KV: kv,
	} as unknown as Env;

	return { app, env };
}

describe("Channel Link Handler", () => {
	it("links identity with valid nonce", async () => {
		const kv = makeKv("telegram:12345");
		const db = makeDb();
		const { app, env } = createApp(kv, db);

		const res = await app.request(
			"/auth/channel-link?channel=telegram&uid=12345&nonce=abcdefghijklmnopqrstuvwx",
			undefined,
			env,
		);

		expect(res.status).toBe(200);
		const html = await res.text();
		expect(html).toContain("Identity Verified");
		expect(html).toContain("test@example.com");

		// Nonce consumed
		expect(kv.delete).toHaveBeenCalledWith("channel-link-nonce:abcdefghijklmnopqrstuvwx");
		// D1 upsert called with channel_identities SQL
		expect(db.prepare.mock.calls.some((c: string[]) => c[0].includes("channel_identities"))).toBe(true);
	});

	it("returns 400 for expired/missing nonce", async () => {
		const kv = makeKv(null); // No nonce found
		const db = makeDb();
		const { app, env } = createApp(kv, db);

		const res = await app.request(
			"/auth/channel-link?channel=telegram&uid=12345&nonce=abcdefghijklmnopqrstuvwx",
			undefined,
			env,
		);

		expect(res.status).toBe(400);
		const html = await res.text();
		expect(html).toContain("Link Expired");
	});

	it("returns 400 for nonce bound to different channel:uid", async () => {
		const kv = makeKv("telegram:99999"); // Nonce bound to different user
		const db = makeDb();
		const { app, env } = createApp(kv, db);

		const res = await app.request(
			"/auth/channel-link?channel=telegram&uid=12345&nonce=abcdefghijklmnopqrstuvwx",
			undefined,
			env,
		);

		expect(res.status).toBe(400);
		const html = await res.text();
		expect(html).toContain("Invalid Link");
	});

	it("returns 400 for missing query params", async () => {
		const kv = makeKv();
		const db = makeDb();
		const { app, env } = createApp(kv, db);

		const res = await app.request("/auth/channel-link", undefined, env);

		expect(res.status).toBe(400);
	});

	it("returns 400 for invalid channel", async () => {
		const kv = makeKv();
		const db = makeDb();
		const { app, env } = createApp(kv, db);

		const res = await app.request(
			"/auth/channel-link?channel=whatsapp&uid=12345&nonce=abcdefghijklmnopqrstuvwx",
			undefined,
			env,
		);

		expect(res.status).toBe(400);
	});

	it("returns 401 without CF Access identity", async () => {
		const kv = makeKv("telegram:12345");
		const db = makeDb();
		const { app, env } = createApp(kv, db, null); // No userId

		const res = await app.request(
			"/auth/channel-link?channel=telegram&uid=12345&nonce=abcdefghijklmnopqrstuvwx",
			undefined,
			env,
		);

		expect(res.status).toBe(401);
	});

	it("returns 401 for dev-user identity (rejects development placeholder)", async () => {
		const kv = makeKv("telegram:12345");
		const db = makeDb();
		const { app, env } = createApp(kv, db, "dev-user");

		const res = await app.request(
			"/auth/channel-link?channel=telegram&uid=12345&nonce=abcdefghijklmnopqrstuvwx",
			undefined,
			env,
		);

		expect(res.status).toBe(401);
	});

	it("returns 500 with recovery on D1 write failure", async () => {
		const kv = makeKv("telegram:12345");
		const db = makeDb();
		db.prepare = vi.fn().mockReturnValue({
			bind: vi.fn().mockReturnValue({
				run: vi.fn().mockRejectedValue(new Error("D1 write failed")),
				first: vi.fn().mockResolvedValue(null),
			}),
			first: vi.fn().mockResolvedValue(null),
		});
		const { app, env } = createApp(kv, db);

		const res = await app.request(
			"/auth/channel-link?channel=telegram&uid=12345&nonce=abcdefghijklmnopqrstuvwx",
			undefined,
			env,
		);

		expect(res.status).toBe(500);
		const html = await res.text();
		expect(html).toContain("Linking Failed");
		// Nonce consumed before D1 write
		expect(kv.delete).toHaveBeenCalledWith("channel-link-nonce:abcdefghijklmnopqrstuvwx");
		// Nonce restored for retry (5-min grace)
		expect(kv.put).toHaveBeenCalledWith(
			"channel-link-nonce:abcdefghijklmnopqrstuvwx",
			"telegram:12345",
			{ expirationTtl: 300 },
		);
	});
});
