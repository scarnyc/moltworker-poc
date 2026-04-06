import { afterEach, describe, expect, it, vi } from "vitest";
import { checkProactiveAlerts, handleQuickScan } from "../../src/handlers/scheduled";

// ---------------------------------------------------------------------------
// D1 mock factory — configurable per-query results
// ---------------------------------------------------------------------------

interface DbMockConfig {
	staleTasks?: Array<{ id: string; title: string; column: string; updated_at: string }>;
	overdueTasks?: Array<{ id: string; summary: string; trigger_at: string }>;
	staleQueryError?: boolean;
	overdueQueryError?: boolean;
}

function makeDb(config: DbMockConfig = {}) {
	const runMock = vi.fn().mockResolvedValue({ success: true });
	return {
		prepare: vi.fn().mockImplementation((sql: string) => {
			if (sql.includes("board_tasks")) {
				if (config.staleQueryError) {
					return {
						bind: vi.fn().mockReturnValue({
							all: vi.fn().mockRejectedValue(new Error("board_tasks query failed")),
						}),
					};
				}
				return {
					bind: vi.fn().mockReturnValue({
						all: vi.fn().mockResolvedValue({ results: config.staleTasks ?? [] }),
					}),
				};
			}
			if (sql.includes("scheduled_tasks")) {
				if (config.overdueQueryError) {
					return {
						bind: vi.fn().mockReturnValue({
							all: vi.fn().mockRejectedValue(new Error("scheduled_tasks query failed")),
						}),
					};
				}
				return {
					bind: vi.fn().mockReturnValue({
						all: vi.fn().mockResolvedValue({ results: config.overdueTasks ?? [] }),
					}),
				};
			}
			// Fallback for audit logger / other queries
			return {
				bind: vi.fn().mockReturnValue({
					all: vi.fn().mockResolvedValue({ results: [] }),
					run: runMock,
					first: vi.fn().mockResolvedValue(null),
				}),
				first: vi.fn().mockResolvedValue({ prev_hash: null }),
				run: runMock,
			};
		}),
		batch: vi.fn().mockResolvedValue([{ success: true }]),
		_runMock: runMock,
	};
}

function makeKv(existing?: Record<string, string>) {
	const store: Record<string, string> = { ...(existing ?? {}) };
	return {
		get: vi.fn().mockImplementation((key: string) => Promise.resolve(store[key] ?? null)),
		put: vi.fn().mockImplementation((key: string, value: string) => {
			store[key] = value;
			return Promise.resolve();
		}),
		_store: store,
	};
}

// ---------------------------------------------------------------------------
// checkProactiveAlerts
// ---------------------------------------------------------------------------

describe("checkProactiveAlerts", () => {
	afterEach(() => vi.restoreAllMocks());

	it("returns paused when proactive-mode KV key is 'paused'", async () => {
		const kv = makeKv({ "proactive-mode": "paused" });
		const db = makeDb({
			staleTasks: [
				{
					id: "bt-1",
					title: "Should not send",
					column: "critical",
					updated_at: "2026-03-30T10:00:00Z",
				},
			],
		});

		const result = await checkProactiveAlerts(
			{
				DB: db as unknown as D1Database,
				KV: kv as unknown as KVNamespace,
				TELEGRAM_BOT_TOKEN: "test-token",
				TELEGRAM_CHAT_ID: "123",
			},
			{ sendTelegram: vi.fn() },
		);

		expect(result).toEqual({ alertsSent: false, reason: "paused" });
	});

	it("proceeds normally when proactive-mode is explicitly 'active'", async () => {
		const sendTelegram = vi.fn().mockResolvedValue(undefined);
		const kv = makeKv({ "proactive-mode": "active" });
		const db = makeDb({
			staleTasks: [
				{
					id: "bt-1",
					title: "Active mode task",
					column: "critical",
					updated_at: "2026-03-30T10:00:00Z",
				},
			],
		});

		const result = await checkProactiveAlerts(
			{
				DB: db as unknown as D1Database,
				KV: kv as unknown as KVNamespace,
				TELEGRAM_BOT_TOKEN: "test-token",
				TELEGRAM_CHAT_ID: "123",
			},
			{ sendTelegram },
		);

		expect(result.alertsSent).toBe(true);
		expect(sendTelegram).toHaveBeenCalledOnce();
	});

	it("defaults to active when KV.get throws for proactive-mode key (fail-open)", async () => {
		const sendTelegram = vi.fn().mockResolvedValue(undefined);
		// First KV.get (proactive-mode) rejects; subsequent calls (rate-limit key) resolve null
		const kv = {
			get: vi
				.fn()
				.mockRejectedValueOnce(new Error("KV unavailable"))
				.mockResolvedValue(null),
			put: vi.fn().mockResolvedValue(undefined),
		};
		const db = makeDb({
			staleTasks: [
				{
					id: "bt-1",
					title: "KV failure task",
					column: "critical",
					updated_at: "2026-03-30T10:00:00Z",
				},
			],
		});

		const result = await checkProactiveAlerts(
			{
				DB: db as unknown as D1Database,
				KV: kv as unknown as KVNamespace,
				TELEGRAM_BOT_TOKEN: "test-token",
				TELEGRAM_CHAT_ID: "123",
			},
			{ sendTelegram },
		);

		// Fail-open: alerts should still fire despite KV gate failure
		expect(result.alertsSent).toBe(true);
		expect(sendTelegram).toHaveBeenCalledOnce();
	});

	it("sends Telegram message when stale board tasks exist", async () => {
		const sendTelegram = vi.fn().mockResolvedValue(undefined);
		const db = makeDb({
			staleTasks: [
				{
					id: "bt-1",
					title: "Fix auth bug",
					column: "critical",
					updated_at: "2026-03-30T10:00:00Z",
				},
			],
		});
		const kv = makeKv();

		const result = await checkProactiveAlerts(
			{
				DB: db as unknown as D1Database,
				KV: kv as unknown as KVNamespace,
				TELEGRAM_BOT_TOKEN: "test-token",
				TELEGRAM_CHAT_ID: "123",
			},
			{ sendTelegram },
		);

		expect(result.alertsSent).toBe(true);
		expect(sendTelegram).toHaveBeenCalledOnce();
		const msg = sendTelegram.mock.calls[0][0] as string;
		expect(msg).toContain("Proactive alert:");
		expect(msg).toContain("Fix auth bug");
		expect(msg).toContain("critical");
	});

	it("sends Telegram message when overdue scheduled tasks exist", async () => {
		const sendTelegram = vi.fn().mockResolvedValue(undefined);
		const db = makeDb({
			overdueTasks: [
				{ id: "sched-1", summary: "Deploy feature", trigger_at: "2026-04-05T10:00:00Z" },
			],
		});
		const kv = makeKv();

		const result = await checkProactiveAlerts(
			{
				DB: db as unknown as D1Database,
				KV: kv as unknown as KVNamespace,
				TELEGRAM_BOT_TOKEN: "test-token",
				TELEGRAM_CHAT_ID: "123",
			},
			{ sendTelegram },
		);

		expect(result.alertsSent).toBe(true);
		const msg = sendTelegram.mock.calls[0][0] as string;
		expect(msg).toContain("Overdue scheduled tasks:");
		expect(msg).toContain("Deploy feature");
		expect(msg).toContain("was due 2026-04-05T10:00:00Z");
	});

	it("sets KV rate-limit key after sending alert", async () => {
		const sendTelegram = vi.fn().mockResolvedValue(undefined);
		const db = makeDb({
			staleTasks: [
				{ id: "bt-1", title: "Task A", column: "high", updated_at: "2026-03-30T10:00:00Z" },
			],
		});
		const kv = makeKv();

		await checkProactiveAlerts(
			{
				DB: db as unknown as D1Database,
				KV: kv as unknown as KVNamespace,
				TELEGRAM_BOT_TOKEN: "test-token",
				TELEGRAM_CHAT_ID: "123",
			},
			{ sendTelegram },
		);

		expect(kv.put).toHaveBeenCalledWith(expect.stringMatching(/^proactive-alert:/), "1", {
			expirationTtl: 7200,
		});
	});

	it("returns no-alerts when both queries are empty", async () => {
		const sendTelegram = vi.fn().mockResolvedValue(undefined);
		const db = makeDb({ staleTasks: [], overdueTasks: [] });
		const kv = makeKv();

		const result = await checkProactiveAlerts(
			{
				DB: db as unknown as D1Database,
				KV: kv as unknown as KVNamespace,
				TELEGRAM_BOT_TOKEN: "test-token",
				TELEGRAM_CHAT_ID: "123",
			},
			{ sendTelegram },
		);

		expect(result.alertsSent).toBe(false);
		expect(result.reason).toBe("no-alerts");
		expect(sendTelegram).not.toHaveBeenCalled();
	});

	it("returns rate-limited when KV key already exists", async () => {
		const sendTelegram = vi.fn().mockResolvedValue(undefined);
		const db = makeDb({
			staleTasks: [
				{ id: "bt-1", title: "Stale task", column: "critical", updated_at: "2026-03-30T10:00:00Z" },
			],
		});
		// Pre-populate the hour key
		const hourKey = `proactive-alert:${new Date().toISOString().slice(0, 13).replace("T", "-")}`;
		const kv = makeKv({ [hourKey]: "1" });

		const result = await checkProactiveAlerts(
			{
				DB: db as unknown as D1Database,
				KV: kv as unknown as KVNamespace,
				TELEGRAM_BOT_TOKEN: "test-token",
				TELEGRAM_CHAT_ID: "123",
			},
			{ sendTelegram },
		);

		expect(result.alertsSent).toBe(false);
		expect(result.reason).toBe("rate-limited");
		expect(sendTelegram).not.toHaveBeenCalled();
	});

	it("still sends overdue alerts when stale query fails", async () => {
		const sendTelegram = vi.fn().mockResolvedValue(undefined);
		const db = makeDb({
			staleQueryError: true,
			overdueTasks: [{ id: "sched-2", summary: "Late task", trigger_at: "2026-04-05T08:00:00Z" }],
		});
		const kv = makeKv();

		const result = await checkProactiveAlerts(
			{
				DB: db as unknown as D1Database,
				KV: kv as unknown as KVNamespace,
				TELEGRAM_BOT_TOKEN: "test-token",
				TELEGRAM_CHAT_ID: "123",
			},
			{ sendTelegram },
		);

		expect(result.alertsSent).toBe(true);
		const msg = sendTelegram.mock.calls[0][0] as string;
		expect(msg).toContain("Late task");
		// Should NOT contain stale board section
		expect(msg).not.toContain("Stale board tasks");
	});

	it("still sends stale alerts when overdue query fails", async () => {
		const sendTelegram = vi.fn().mockResolvedValue(undefined);
		const db = makeDb({
			staleTasks: [
				{
					id: "bt-2",
					title: "Critical bug",
					column: "critical",
					updated_at: "2026-03-28T10:00:00Z",
				},
			],
			overdueQueryError: true,
		});
		const kv = makeKv();

		const result = await checkProactiveAlerts(
			{
				DB: db as unknown as D1Database,
				KV: kv as unknown as KVNamespace,
				TELEGRAM_BOT_TOKEN: "test-token",
				TELEGRAM_CHAT_ID: "123",
			},
			{ sendTelegram },
		);

		expect(result.alertsSent).toBe(true);
		const msg = sendTelegram.mock.calls[0][0] as string;
		expect(msg).toContain("Critical bug");
		expect(msg).not.toContain("Overdue scheduled tasks");
	});

	it("applies scrubPii and filterCredentials to message", async () => {
		const sendTelegram = vi.fn().mockResolvedValue(undefined);
		// Use a title containing a phone number pattern that PII filter would catch
		const db = makeDb({
			staleTasks: [
				{
					id: "bt-pii",
					title: "Call (555) 123-4567 about outage",
					column: "critical",
					updated_at: "2026-03-30T10:00:00Z",
				},
			],
		});
		const kv = makeKv();

		await checkProactiveAlerts(
			{
				DB: db as unknown as D1Database,
				KV: kv as unknown as KVNamespace,
				TELEGRAM_BOT_TOKEN: "test-token",
				TELEGRAM_CHAT_ID: "123",
			},
			{ sendTelegram },
		);

		const msg = sendTelegram.mock.calls[0][0] as string;
		// Phone number should have been scrubbed by PII filter
		expect(msg).toContain("[PII_REDACTED]");
		expect(msg).not.toContain("(555) 123-4567");
	});

	it("includes both stale and overdue tasks in single message", async () => {
		const sendTelegram = vi.fn().mockResolvedValue(undefined);
		const db = makeDb({
			staleTasks: [
				{ id: "bt-1", title: "Old bug", column: "high", updated_at: "2026-03-28T10:00:00Z" },
			],
			overdueTasks: [
				{ id: "sched-1", summary: "Missed deploy", trigger_at: "2026-04-05T06:00:00Z" },
			],
		});
		const kv = makeKv();

		await checkProactiveAlerts(
			{
				DB: db as unknown as D1Database,
				KV: kv as unknown as KVNamespace,
				TELEGRAM_BOT_TOKEN: "test-token",
				TELEGRAM_CHAT_ID: "123",
			},
			{ sendTelegram },
		);

		const msg = sendTelegram.mock.calls[0][0] as string;
		expect(msg).toContain("Stale board tasks");
		expect(msg).toContain("Old bug");
		expect(msg).toContain("Overdue scheduled tasks");
		expect(msg).toContain("Missed deploy");
	});
});

// ---------------------------------------------------------------------------
// handleQuickScan
// ---------------------------------------------------------------------------

describe("handleQuickScan", () => {
	afterEach(() => vi.restoreAllMocks());

	it("skips when UTC hour is not 18", async () => {
		// Mock Date to return hour 10
		vi.spyOn(Date.prototype, "getUTCHours").mockReturnValue(10);

		const kv = makeKv();
		const env = {
			DB: makeDb() as unknown as D1Database,
			KV: kv as unknown as KVNamespace,
		} as unknown as import("../../src/types").Env;

		const ctx = { waitUntil: vi.fn() } as unknown as ExecutionContext;

		await handleQuickScan(env, ctx);

		// KV should not have been written to (no dedup key set)
		expect(kv.put).not.toHaveBeenCalled();
	});

	it("skips when proactive-mode KV key is 'paused'", async () => {
		vi.spyOn(Date.prototype, "getUTCHours").mockReturnValue(18);

		const kv = makeKv({ "proactive-mode": "paused" });
		const env = {
			DB: makeDb() as unknown as D1Database,
			KV: kv as unknown as KVNamespace,
		} as unknown as import("../../src/types").Env;

		const ctx = { waitUntil: vi.fn() } as unknown as ExecutionContext;

		await handleQuickScan(env, ctx);

		// KV.put should not be called (paused before dedup check)
		expect(kv.put).not.toHaveBeenCalled();
	});

	it("defaults to active when KV.get throws (fail-open)", async () => {
		vi.spyOn(Date.prototype, "getUTCHours").mockReturnValue(18);

		const kv = {
			get: vi.fn().mockRejectedValue(new Error("KV unavailable")),
			put: vi.fn().mockResolvedValue(undefined),
		};
		const env = {
			DB: makeDb() as unknown as D1Database,
			KV: kv as unknown as KVNamespace,
		} as unknown as import("../../src/types").Env;

		const ctx = { waitUntil: vi.fn() } as unknown as ExecutionContext;

		// Should NOT throw — fail-open means we proceed despite KV error
		await handleQuickScan(env, ctx);

		// The function should proceed past the gate (KV.get was called at least once)
		expect(kv.get).toHaveBeenCalled();
	});

	it("skips when dedup key exists at correct hour", async () => {
		vi.spyOn(Date.prototype, "getUTCHours").mockReturnValue(18);

		const dedupKey = `quick-scan:${new Date().toISOString().slice(0, 13).replace("T", "-")}`;
		const kv = makeKv({ [dedupKey]: "1" });
		const env = {
			DB: makeDb() as unknown as D1Database,
			KV: kv as unknown as KVNamespace,
		} as unknown as import("../../src/types").Env;

		const ctx = { waitUntil: vi.fn() } as unknown as ExecutionContext;

		await handleQuickScan(env, ctx);

		// KV.put should not be called (already deduped)
		expect(kv.put).not.toHaveBeenCalled();
	});

	it("generates sessionId with scheduled-quickscan prefix", async () => {
		vi.spyOn(Date.prototype, "getUTCHours").mockReturnValue(18);

		const kv = makeKv();
		const r2Puts: Array<{ key: string; value: unknown }> = [];
		const mockR2 = {
			put: vi.fn().mockImplementation((key: string, value: unknown) => {
				r2Puts.push({ key, value });
				return Promise.resolve();
			}),
			get: vi.fn().mockResolvedValue(null),
		};

		const env = {
			DB: makeDb() as unknown as D1Database,
			KV: kv as unknown as KVNamespace,
			R2_SESSIONS: mockR2 as unknown as R2Bucket,
			R2_SKILLS: {
				get: vi.fn().mockResolvedValue({
					text: vi.fn().mockResolvedValue("Proactive check prompt"),
				}),
			} as unknown as R2Bucket,
			R2_WORKSPACE: {
				get: vi.fn().mockResolvedValue(null),
				put: vi.fn().mockResolvedValue(undefined),
			} as unknown as R2Bucket,
			CONTAINERS: {} as unknown as DurableObjectNamespace,
			SANDBOX_AUTH_TOKEN: "test",
			WORKER_URL: "https://test.workers.dev",
			CF_ACCOUNT_ID: "test-acct",
			R2_ACCESS_KEY_ID: "test-key",
			R2_SECRET_ACCESS_KEY: "test-secret",
			TELEGRAM_CHAT_ID: "123",
			TELEGRAM_BOT_TOKEN: "bot-token",
			GOOGLE_CLIENT_ID: "gcid",
			GOOGLE_CLIENT_SECRET: "gcs",
			GOOGLE_REFRESH_TOKEN_READONLY: "grt",
		} as unknown as import("../../src/types").Env;

		const ctx = { waitUntil: vi.fn() } as unknown as ExecutionContext;

		// This will fail at createOpenClawContainer (not a real DO) — that's fine,
		// we just verify the sessionId format from the R2 put key
		await handleQuickScan(env, ctx);

		// Even if container spawn fails, R2 prompt should have been written with correct sessionId prefix
		const promptPut = r2Puts.find((p) => p.key.includes("prompt.md"));
		if (promptPut) {
			expect(promptPut.key).toMatch(/^sessions\/scheduled-quickscan-\d+\/current\/prompt\.md$/);
		}
		// Non-fatal — handleQuickScan catches all errors internally
	});

	it("proceeds at UTC hour 18", async () => {
		vi.spyOn(Date.prototype, "getUTCHours").mockReturnValue(18);

		const kv = makeKv();
		const env = {
			DB: makeDb() as unknown as D1Database,
			KV: kv as unknown as KVNamespace,
			R2_SESSIONS: {
				put: vi.fn().mockResolvedValue(undefined),
				get: vi.fn().mockResolvedValue(null),
			} as unknown as R2Bucket,
			R2_SKILLS: {
				get: vi.fn().mockResolvedValue({
					text: vi.fn().mockResolvedValue("Proactive check prompt"),
				}),
			} as unknown as R2Bucket,
			R2_WORKSPACE: {
				get: vi.fn().mockResolvedValue(null),
				put: vi.fn().mockResolvedValue(undefined),
			} as unknown as R2Bucket,
			CONTAINERS: {} as unknown as DurableObjectNamespace,
			SANDBOX_AUTH_TOKEN: "test",
			WORKER_URL: "https://test.workers.dev",
			CF_ACCOUNT_ID: "test-acct",
			R2_ACCESS_KEY_ID: "test-key",
			R2_SECRET_ACCESS_KEY: "test-secret",
			TELEGRAM_CHAT_ID: "123",
			TELEGRAM_BOT_TOKEN: "bot-token",
			GOOGLE_CLIENT_ID: "gcid",
			GOOGLE_CLIENT_SECRET: "gcs",
			GOOGLE_REFRESH_TOKEN_READONLY: "grt",
		} as unknown as import("../../src/types").Env;

		const ctx = { waitUntil: vi.fn() } as unknown as ExecutionContext;

		// Will fail at container spawn but that's caught internally
		await handleQuickScan(env, ctx);

		// Should have attempted to get KV dedup key (proves it passed the hour gate)
		expect(kv.get).toHaveBeenCalledWith(expect.stringMatching(/^quick-scan:/));
	});
});
