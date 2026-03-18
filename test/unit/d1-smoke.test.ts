import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";

describe("D1 smoke test", () => {
  it("should have audit_log table", async () => {
    const result = await env.DB.prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name='audit_log'"
    ).first<{ name: string }>();
    expect(result?.name).toBe("audit_log");
  });

  it("should have sessions table", async () => {
    const result = await env.DB.prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name='sessions'"
    ).first<{ name: string }>();
    expect(result?.name).toBe("sessions");
  });

  it("should have credentials_meta table", async () => {
    const result = await env.DB.prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name='credentials_meta'"
    ).first<{ name: string }>();
    expect(result?.name).toBe("credentials_meta");
  });

  it("should have pending_confirmations table", async () => {
    const result = await env.DB.prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name='pending_confirmations'"
    ).first<{ name: string }>();
    expect(result?.name).toBe("pending_confirmations");
  });

  it("should enforce pending_confirmations status check constraint", async () => {
    await expect(
      env.DB.prepare(
        "INSERT INTO pending_confirmations (id, request_id, session_id, tool_name, status) VALUES (?, ?, ?, ?, ?)"
      ).bind("test-1", "req-1", "sess-1", "jira.search", "invalid_status").run()
    ).rejects.toThrow();
  });
});
