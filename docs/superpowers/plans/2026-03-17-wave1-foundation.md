# Wave 1: Foundation -- Implementation Plan

> **For agentic workers:** REQUIRED: Spin up an agent team to implement this plan. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Deployable Cloudflare Worker skeleton with Hono, D1 schema, security primitives (Invariants #1, #2, #5, #6, #7, #8), middleware stack, and health endpoint -- all with tests.

**Architecture:** Two containers, two agents, one security boundary. The Worker is NOT the agent runtime -- it is the security boundary. OpenClaw runs the agent loop inside the Productivity Container, calling GPT 4.5 via the Worker's LLM proxy (AI Gateway). The Worker provides: MCP server (security gate for API tools + HITL), LLM proxy, OAuth refresh, Telegram webhook. This wave builds the foundation: types, middleware, security modules, D1 schema, and health check. No container integration yet (that's Wave 2-3). All modules are independently testable with Vitest + `@cloudflare/vitest-pool-workers`.

```
User
  | HTTPS
  v
Zero Trust Access (JWT)
  |
  v
+-------------------------------------------------------------+
|  CLOUDFLARE WORKER (Hono) -- Security Boundary               |
|                                                              |
|  Middleware: JWT validation, Request ID, Audit, Policy Freeze|
|                                                              |
|  Routes:                                                     |
|    GET  /api/health                                          |
|    POST /api/mcp             -- MCP server (Jira, Granola,   |
|                                 Brave, tasks) + HITL gate    |
|    POST /api/sandbox/llm     -- LLM proxy -> AI Gateway      |
|                                 -> GPT 4.5                   |
|    POST /api/sandbox/google-auth -- OAuth token refresh      |
|    POST /api/telegram/webhook -- HITL confirmations          |
|    POST /api/agui/events     -- AG-UI event stream (W3)      |
|                                                              |
|  Workers Secrets:                                            |
|    OPENAI_API_KEY (for AI Gateway -> GPT 4.5)                |
|    ATLASSIAN_API_TOKEN, GOOGLE_CLIENT_SECRET,                |
|    GOOGLE_FULL_SCOPE_REFRESH_TOKEN (for write operations),   |
|    GRANOLA_API_KEY, TELEGRAM_BOT_TOKEN, BRAVE_SEARCH_KEY,    |
|    CODE_DEPLOY_KEY (for git push from Code Container)        |
+----------------------------+---------------------------------+
         |                                    |
         v                                    v
+----------------------------+  +----------------------------+
| PRODUCTIVITY CONTAINER     |  | CODE CONTAINER             |
| (enableInternet=true)      |  | (enableInternet=true)      |
|                            |  |                            |
| OpenClaw (agent CLI)       |  | Claude Code CLI            |
| Runs agent loop with       |  | For coding task delegation |
| GPT 4.5 via AI Gateway     |  |                            |
|                            |  | git, node, python, tests   |
| GWS CLI (read-only scopes) |  | Internet for npm/pip/git   |
| Playwright CLI              |  | git push -> HITL approval  |
| python3, node              |  | NO SSH to mac mini         |
|                            |  | NO service credentials     |
| MCP: moltworker (Worker)   |  |                            |
|   Jira, Granola, Brave,    |  | R2: /root/workspace/       |
|   tasks -- HITL gated      |  +----------------------------+
|                            |
| R2: /root/.openclaw/       |
| R2: /root/skills/          |
|                            |
| Env (runtime injection):   |
|  OPENAI_BASE_URL ->        |
|   Worker /api/sandbox/llm  |
|   -> AI Gateway -> GPT 4.5 |
|  MCP_SERVER_URL -> Worker   |
|  SANDBOX_AUTH_TOKEN         |
|  GOOGLE_WORKSPACE_CLI_TOKEN |
|   (read-only, 1h)          |
| NO long-lived secrets      |
+----------------------------+
```

**Tech Stack:** TypeScript (strict), Hono, Cloudflare Workers, D1, KV, R2, Zod, Vitest, Biome, Wrangler

**Spec:** `docs/superpowers/specs/2026-03-17-productivity-agent-mvp-design.md` (Sections 2, 6, 7, 10, 11, 12)

---

## File Structure

```
src/
├── worker.ts                    # Hono app, route registration, scheduled() stub, default export
├── types.ts                     # Env bindings, PolicyConfig, container configs, shared types
├── errors.ts                    # Custom error classes (EgressError, PolicyViolationError, etc.)
│
├── middleware/
│   ├── request-id.ts            # UUID per request via crypto.randomUUID()
│   ├── audit.ts                 # D1 audit_log insert (Invariant #2)
│   ├── policy-freeze.ts         # Object.freeze() on first request (Invariant #6)
│   └── jwt-validation.ts       # CF Access JWT validation (Zero Trust)
│
├── security/
│   ├── credential-patterns.ts   # Single source of truth: regex array
│   ├── credential-filter.ts     # filter() + containsCredential() using patterns
│   ├── ssrf-guard.ts            # validateEgressDestination() (Invariant #8)
│   └── network-policy.ts       # Domain allowlist/denylist for egress proxying
│
├── services/
│   └── audit-logger.ts          # D1 insert helper for audit_log table
│
└── handlers/
    └── health.ts                # GET /api/health

migrations/
└── 001_initial_schema.sql       # D1 schema (sessions, audit_log, credentials_meta, pending_confirmations)

test/
├── apply-migrations.ts          # Vitest setup file: apply D1 migrations
├── unit/
│   ├── credential-filter.test.ts
│   ├── ssrf-guard.test.ts
│   ├── network-policy.test.ts
│   ├── policy-freeze.test.ts
│   └── audit-logger.test.ts
├── integration/
│   ├── health.test.ts
│   └── audit-logging.test.ts
└── fixtures/
    (none in Wave 1)

wrangler.toml
biome.json
tsconfig.json
package.json
vitest.config.ts
```

---

## Task 1: Bootstrap Project

**Files:**
- Create: `package.json`
- Create: `wrangler.toml`
- Create: `tsconfig.json`
- Create: `biome.json`
- Create: `vitest.config.ts`
- Create: `src/worker.ts` (minimal)

- [ ] **Step 1: Scaffold Hono + Cloudflare Workers project**

```bash
cd /Users/wills_mac_mini/Code/moltworker-poc
pnpm create hono@latest . -- --template cloudflare-workers
```

If the interactive prompt asks questions, select: Cloudflare Workers, TypeScript.

If this fails because the directory is non-empty, create `package.json` manually:

```json
{
  "name": "moltworker",
  "private": true,
  "scripts": {
    "dev": "wrangler dev",
    "deploy": "wrangler deploy",
    "test": "vitest run",
    "test:watch": "vitest",
    "typecheck": "tsc --noEmit",
    "lint": "biome check .",
    "format": "biome format --write .",
    "format:check": "biome format ."
  },
  "dependencies": {
    "hono": "^4",
    "zod": "^3"
  },
  "devDependencies": {
    "@biomejs/biome": "^1",
    "@cloudflare/vitest-pool-workers": "^0",
    "@cloudflare/workers-types": "^4",
    "typescript": "^5",
    "vitest": "^3",
    "wrangler": "^4"
  }
}
```

Then: `pnpm install`

- [ ] **Step 2: Create `wrangler.toml`**

Write `wrangler.toml` with all bindings (D1, R2, KV, Cron). Use `wrangler.toml` not `.jsonc`:

```toml
name = "moltworker"
main = "src/worker.ts"
compatibility_date = "2026-03-15"
compatibility_flags = ["nodejs_compat"]

[triggers]
crons = ["30 11 * * *"]

[[d1_databases]]
binding = "DB"
database_name = "moltworker-db"
database_id = "local"

[[r2_buckets]]
binding = "R2"
bucket_name = "moltworker-storage"

[[kv_namespaces]]
binding = "KV"
id = "local"

[vars]
ENVIRONMENT = "development"
TELEGRAM_CHAT_ID = ""
```

- [ ] **Step 3: Create `tsconfig.json`**

```json
{
  "compilerOptions": {
    "target": "ES2022",
    "module": "ESNext",
    "moduleResolution": "bundler",
    "strict": true,
    "skipLibCheck": true,
    "lib": ["ES2022"],
    "types": ["@cloudflare/workers-types", "@cloudflare/vitest-pool-workers"],
    "jsx": "react-jsx",
    "jsxImportSource": "hono/jsx",
    "forceConsistentCasingInFileNames": true,
    "noUncheckedIndexedAccess": true,
    "noEmit": true
  },
  "include": ["src/**/*.ts", "test/**/*.ts"],
  "exclude": ["node_modules"]
}
```

- [ ] **Step 4: Create `biome.json`**

```json
{
  "$schema": "https://biomejs.dev/schemas/1.9.4/schema.json",
  "organizeImports": { "enabled": true },
  "formatter": {
    "enabled": true,
    "indentStyle": "tab",
    "lineWidth": 100
  },
  "linter": {
    "enabled": true,
    "rules": {
      "recommended": true,
      "correctness": {
        "noUnusedVariables": "error",
        "noUnusedImports": "error"
      }
    }
  }
}
```

- [ ] **Step 5: Create `vitest.config.ts`**

Use `@cloudflare/vitest-pool-workers` with D1 migration support:

```typescript
import path from "node:path";
import {
  defineWorkersConfig,
  readD1Migrations,
} from "@cloudflare/vitest-pool-workers/config";

export default defineWorkersConfig(async () => {
  const migrationsPath = path.join(__dirname, "migrations");
  const migrations = await readD1Migrations(migrationsPath);

  return {
    test: {
      setupFiles: ["./test/apply-migrations.ts"],
      poolOptions: {
        workers: {
          wrangler: { configPath: "./wrangler.toml" },
          miniflare: {
            bindings: { TEST_MIGRATIONS: migrations },
          },
        },
      },
    },
  };
});
```

- [ ] **Step 6: Create minimal `src/worker.ts`**

```typescript
import { Hono } from "hono";

type Env = {
  DB: D1Database;
  KV: KVNamespace;
  R2: R2Bucket;
  ENVIRONMENT: string;
};

const app = new Hono<{ Bindings: Env }>();

app.get("/api/health", (c) => {
  return c.json({ status: "ok" });
});

export default {
  fetch: app.fetch,
  scheduled: async (_event: ScheduledEvent, _env: Env, _ctx: ExecutionContext) => {
    // Scheduled tasks -- implemented in Wave 3
  },
};
```

- [ ] **Step 7: Verify project boots**

Run: `pnpm dev`

Expected: Wrangler starts local dev server. Visit `http://localhost:8787/api/health` and see `{"status":"ok"}`.

Run: `pnpm typecheck`

Expected: No errors.

- [ ] **Step 8: Commit**

```bash
git init
echo "node_modules/\n.wrangler/\ndist/\n.dev.vars" > .gitignore
git add package.json pnpm-lock.yaml wrangler.toml tsconfig.json biome.json vitest.config.ts src/worker.ts .gitignore
git commit -m "feat: bootstrap Hono + Cloudflare Workers project

Hono app with D1/KV/R2 bindings, Biome, Vitest, strict TypeScript.
Health endpoint at GET /api/health."
```

---

## Task 2: Types, Errors, and Architecture Documentation

**Files:**
- Create: `src/types.ts`
- Create: `src/errors.ts`
- Modify: `src/worker.ts` (import Env from types.ts)

- [ ] **Step 1: Create `src/types.ts`**

All shared types and Env bindings. The single source of truth for the Worker's shape. Note: this reflects the corrected architecture -- Worker is security boundary, not agent runtime. OpenClaw runs in the Productivity Container with GPT 4.5 via AI Gateway.

```typescript
// Architecture note (Wave 1, 2026-03-17):
// Worker = security boundary (Hono). NOT the agent runtime.
// Agent loop: OpenClaw in Productivity Container, calling GPT 4.5
//   via Worker LLM proxy -> AI Gateway.
// Worker provides: MCP server (HITL-gated API tools), LLM proxy,
//   OAuth refresh, Telegram webhook for confirmations.
// Two containers: Productivity (OpenClaw + GWS CLI) and Code (Claude Code CLI).
// Container SDK integration in Wave 2.

export type Env = {
  // Cloudflare bindings
  DB: D1Database;
  KV: KVNamespace;
  R2: R2Bucket;

  // Workers Secrets (set via `wrangler secret put`)
  OPENAI_API_KEY: string;
  ATLASSIAN_API_TOKEN: string;
  ATLASSIAN_EMAIL: string;
  GOOGLE_CLIENT_ID: string;
  GOOGLE_CLIENT_SECRET: string;
  GOOGLE_FULL_SCOPE_REFRESH_TOKEN: string;
  GRANOLA_API_KEY: string;
  TELEGRAM_BOT_TOKEN: string;
  BRAVE_SEARCH_KEY: string;
  CODE_DEPLOY_KEY: string;

  // Environment variables (wrangler.toml [vars])
  ENVIRONMENT: string;
  TELEGRAM_CHAT_ID: string;
};

export interface JwtClaims {
  readonly sub: string;
  readonly email: string;
  readonly aud: string | string[];
  readonly iss: string;
  readonly iat: number;
  readonly exp: number;
}

export interface PolicyConfig {
  readonly networkPolicy: Readonly<NetworkPolicyConfig>;
  readonly confirmationPolicy: Readonly<ConfirmationPolicy>;
  readonly credentialBindings: readonly CredentialBinding[];
  readonly blockedCategories: readonly string[];
}

export interface NetworkPolicyConfig {
  readonly allowedDomains: readonly string[];
  readonly deniedDomains: readonly string[];
  readonly deniedPatterns: readonly RegExp[];
}

export interface ConfirmationPolicy {
  readonly alwaysConfirm: readonly string[];
  readonly neverConfirm: readonly string[];
}

export interface CredentialBinding {
  readonly service: string;
  readonly boundDomains: readonly string[];
  readonly placeholder: string;
  readonly authType: "bearer" | "basic" | "query_param";
}

export interface ProductivityContainerConfig {
  readonly sleepAfter: string;
  readonly env: {
    readonly GOOGLE_WORKSPACE_CLI_TOKEN: string;
  };
}

export interface CodeContainerConfig {
  readonly sleepAfter: string;
  // No credentials at all.
}

export interface AuditEntry {
  request_id: string;
  action: string;
  actor: string;
  details: string;
}
```

- [ ] **Step 2: Create `src/errors.ts`**

```typescript
export class EgressError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EgressError";
  }
}

export class PolicyViolationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PolicyViolationError";
  }
}

export class AuthenticationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AuthenticationError";
  }
}
```

- [ ] **Step 3: Update `src/worker.ts` to import Env from types**

Replace the inline `type Env` in `worker.ts` with `import type { Env } from "./types";`.

- [ ] **Step 4: Run typecheck**

Run: `pnpm typecheck`
Expected: No errors.

- [ ] **Step 5: Commit**

```bash
git add src/types.ts src/errors.ts src/worker.ts
git commit -m "feat: add shared types and error classes

Env bindings (Telegram, not Slack), PolicyConfig with NetworkPolicy
and ConfirmationPolicy, ProductivityContainerConfig, CodeContainerConfig,
JwtClaims. Architecture documented: Worker = security boundary,
OpenClaw agent loop in Productivity Container via GPT 4.5 + AI Gateway."
```

---

## Task 3: D1 Schema Migration (Invariants #2, #7)

**Files:**
- Create: `migrations/001_initial_schema.sql`
- Create: `test/apply-migrations.ts`

- [ ] **Step 1: Create `migrations/001_initial_schema.sql`**

Three core tables plus pending_confirmations for HITL. No tasks table (that's Wave 3).

```sql
-- sessions: interactive follow-up session tracking
CREATE TABLE IF NOT EXISTS sessions (
  id               TEXT PRIMARY KEY,
  user_id          TEXT NOT NULL,
  briefing_date    TEXT NOT NULL,
  created_at       TEXT NOT NULL DEFAULT (datetime('now')),
  expires_at       TEXT NOT NULL,
  conversation     TEXT NOT NULL DEFAULT '[]',
  briefing_summary TEXT DEFAULT ''
);

CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at);

-- audit_log: append-only audit log (Invariant #2, #7)
-- prev_hash + entry_hash form a SHA-256 hash chain for tamper evidence
CREATE TABLE IF NOT EXISTS audit_log (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  request_id  TEXT NOT NULL,
  timestamp   TEXT NOT NULL DEFAULT (datetime('now')),
  action      TEXT NOT NULL,
  actor       TEXT NOT NULL,
  details     TEXT NOT NULL DEFAULT '{}',
  prev_hash   TEXT,
  entry_hash  TEXT
);

CREATE INDEX IF NOT EXISTS idx_audit_timestamp ON audit_log(timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_audit_request ON audit_log(request_id);

-- credentials_meta: credential binding metadata (not the secrets themselves)
CREATE TABLE IF NOT EXISTS credentials_meta (
  service       TEXT PRIMARY KEY,
  bound_domains TEXT NOT NULL,
  placeholder   TEXT NOT NULL,
  auth_type     TEXT NOT NULL,
  last_used     TEXT,
  notes         TEXT DEFAULT ''
);

-- pending_confirmations: HITL confirmation tracking for Telegram-based approvals
CREATE TABLE IF NOT EXISTS pending_confirmations (
  id          TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
  request_id  TEXT NOT NULL,
  session_id  TEXT NOT NULL,
  tool_name   TEXT NOT NULL,
  tool_args   TEXT NOT NULL DEFAULT '{}',
  status      TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'denied', 'expired')),
  created_at  TEXT NOT NULL DEFAULT (datetime('now')),
  resolved_at TEXT,
  resolved_by TEXT
);

CREATE INDEX IF NOT EXISTS idx_confirmations_status ON pending_confirmations(status, created_at);
CREATE INDEX IF NOT EXISTS idx_confirmations_session ON pending_confirmations(session_id);
```

- [ ] **Step 2: Create `test/apply-migrations.ts`**

Vitest setup file that applies D1 migrations before each test suite:

```typescript
import {
  applyD1Migrations,
  env,
} from "cloudflare:test";

await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
```

- [ ] **Step 3: Verify migrations apply**

Create a trivial test to confirm D1 is working:

Create `test/unit/d1-smoke.test.ts`:

```typescript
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
```

- [ ] **Step 4: Run tests**

Run: `pnpm test`
Expected: All 5 tests pass.

- [ ] **Step 5: Commit**

```bash
git add migrations/ test/apply-migrations.ts test/unit/d1-smoke.test.ts
git commit -m "feat: add D1 schema migration (Invariants #2, #7)

4 tables: sessions, audit_log (with hash chain columns), credentials_meta,
pending_confirmations (HITL for Telegram approvals).
Vitest setup applies migrations before tests. Smoke tests verify."
```

---

## Task 4: Credential Patterns and Filter (Invariants #1, #5)

**Files:**
- Create: `src/security/credential-patterns.ts`
- Create: `src/security/credential-filter.ts`
- Create: `test/unit/credential-filter.test.ts`

- [ ] **Step 1: Write failing tests**

Create `test/unit/credential-filter.test.ts`:

```typescript
import { describe, expect, it } from "vitest";
import { CredentialFilter } from "../../src/security/credential-filter";

describe("CredentialFilter", () => {
  describe("filter", () => {
    it("should redact Telegram bot tokens", () => {
      const input = "token: 123456789:ABCdefGHIjklMNOpqrsTUVwxyz_0123456789";
      const result = CredentialFilter.filter(input);
      expect(result).not.toContain("ABCdefGHI");
      expect(result).toContain("[REDACTED]");
    });

    it("should redact GitHub PATs", () => {
      const input = "auth: ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefgh";
      const result = CredentialFilter.filter(input);
      expect(result).toBe("auth: [REDACTED]");
    });

    it("should redact OpenAI/Anthropic keys", () => {
      const input = "key: sk-abcdefghijklmnopqrstuvwxyz0123456789";
      const result = CredentialFilter.filter(input);
      expect(result).toBe("key: [REDACTED]");
    });

    it("should redact Google API keys", () => {
      const input = "key: AIzaSyA-fake-key-for-testing-12345678901";
      const result = CredentialFilter.filter(input);
      expect(result).toBe("key: [REDACTED]");
    });

    it("should redact Google OAuth tokens", () => {
      const input = "Bearer ya29.a0AfH6SMA-fake-access-token-value";
      const result = CredentialFilter.filter(input);
      expect(result).toBe("Bearer [REDACTED]");
    });

    it("should redact Atlassian API tokens", () => {
      const input = "token: ATATT3xFfGF0abcdefghijklmnopqrstuvwxyz";
      const result = CredentialFilter.filter(input);
      expect(result).toBe("token: [REDACTED]");
    });

    it("should redact Brave Search API keys", () => {
      const input = "key: BSA-abcdefghijklmnop0123456789";
      const result = CredentialFilter.filter(input);
      expect(result).toContain("[REDACTED]");
      expect(result).not.toContain("BSA-");
    });

    it("should redact our own placeholder tokens", () => {
      const input = "using MOLTWORKER_PLACEHOLDER_TELEGRAM_BOT_TOKEN here";
      const result = CredentialFilter.filter(input);
      expect(result).toBe("using [REDACTED] here");
    });

    it("should redact multiple credentials in one string", () => {
      const input = "key: sk-abcdefghijklmnopqrstuvwxyz012345678 and ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefgh";
      const result = CredentialFilter.filter(input);
      expect(result).not.toContain("sk-");
      expect(result).not.toContain("ghp_");
    });

    it("should not modify strings without credentials", () => {
      const input = "Hello, this is a normal response with no secrets.";
      expect(CredentialFilter.filter(input)).toBe(input);
    });

    it("should handle empty string", () => {
      expect(CredentialFilter.filter("")).toBe("");
    });
  });

  describe("containsCredential", () => {
    it("should return true when credentials present", () => {
      expect(CredentialFilter.containsCredential("key sk-abcdefghijklmnopqrstuvwxyz012345678")).toBe(true);
    });

    it("should return false when no credentials present", () => {
      expect(CredentialFilter.containsCredential("just normal text")).toBe(false);
    });
  });
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `pnpm test test/unit/credential-filter.test.ts`
Expected: FAIL -- module not found.

- [ ] **Step 3: Create `src/security/credential-patterns.ts`**

Single source of truth. Each pattern uses a factory function to avoid `/g` lastIndex state bugs.

> **Spec deviation (intentional):** The spec's `CredentialFilter` uses `private static readonly PATTERNS: RegExp[]` with `/g` flags stored as class statics. This causes a bug: `/g` regexes maintain `lastIndex` between calls, so calling `filter()` twice on the same text can miss matches. The factory pattern below creates fresh regex instances per invocation.

```typescript
/**
 * Credential pattern definitions -- single source of truth.
 * Each entry returns a fresh RegExp to avoid /g lastIndex state bugs.
 */
export const CREDENTIAL_PATTERN_FACTORIES: Array<{
  name: string;
  create: () => RegExp;
}> = [
  { name: "telegram_bot_token", create: () => /[0-9]{8,10}:[A-Za-z0-9_-]{35}/g },
  { name: "github_pat", create: () => /ghp_[0-9a-zA-Z]{36}/g },
  { name: "github_fine_grained", create: () => /github_pat_[0-9a-zA-Z_]{82}/g },
  { name: "openai_anthropic_key", create: () => /sk-[a-zA-Z0-9]{32,}/g },
  { name: "google_api_key", create: () => /AIza[0-9A-Za-z_-]{35}/g },
  { name: "google_oauth_token", create: () => /ya29\.[0-9A-Za-z_-]+/g },
  { name: "atlassian_api_token", create: () => /ATATT[0-9A-Za-z_+/=-]{20,}/g },
  { name: "aws_access_key", create: () => /AKIA[0-9A-Z]{16}/g },
  { name: "brave_search_key", create: () => /BSA-[a-zA-Z0-9]{20,}/g },
  { name: "moltworker_placeholder", create: () => /MOLTWORKER_PLACEHOLDER_[A-Z_]+/g },
];
```

- [ ] **Step 4: Create `src/security/credential-filter.ts`**

```typescript
import { CREDENTIAL_PATTERN_FACTORIES } from "./credential-patterns";

const REDACTED = "[REDACTED]";

export class CredentialFilter {
  static filter(text: string): string {
    let result = text;
    for (const factory of CREDENTIAL_PATTERN_FACTORIES) {
      result = result.replace(factory.create(), REDACTED);
    }
    return result;
  }

  static containsCredential(text: string): boolean {
    return CREDENTIAL_PATTERN_FACTORIES.some((factory) => factory.create().test(text));
  }
}
```

- [ ] **Step 5: Run tests to verify they pass**

Run: `pnpm test test/unit/credential-filter.test.ts`
Expected: All tests PASS.

- [ ] **Step 6: Commit**

```bash
git add src/security/ test/unit/credential-filter.test.ts
git commit -m "feat: credential filter with pattern registry (Invariants #1, #5)

Factory-based patterns avoid /g lastIndex state bugs.
Covers Telegram, GitHub, OpenAI, Google, Atlassian, AWS, Brave, placeholders."
```

---

## Task 5: SSRF Guard (Invariant #8)

**Files:**
- Create: `src/security/ssrf-guard.ts`
- Create: `test/unit/ssrf-guard.test.ts`

- [ ] **Step 1: Write failing tests**

Create `test/unit/ssrf-guard.test.ts`:

```typescript
import { describe, expect, it } from "vitest";
import { validateEgressDestination } from "../../src/security/ssrf-guard";

describe("SSRF Guard", () => {
  it("should allow valid HTTPS URLs", () => {
    expect(() => validateEgressDestination(new URL("https://api.telegram.org/bot123/sendMessage"))).not.toThrow();
    expect(() => validateEgressDestination(new URL("https://mycompany.atlassian.net/rest/api/3/search"))).not.toThrow();
    expect(() => validateEgressDestination(new URL("https://www.googleapis.com/calendar/v3/events"))).not.toThrow();
  });

  it("should block HTTP (non-TLS)", () => {
    expect(() => validateEgressDestination(new URL("http://api.telegram.org/bot123/sendMessage"))).toThrow("HTTPS");
  });

  it("should block localhost", () => {
    expect(() => validateEgressDestination(new URL("https://localhost/secret"))).toThrow();
    expect(() => validateEgressDestination(new URL("https://127.0.0.1/secret"))).toThrow();
  });

  it("should block private IP ranges", () => {
    expect(() => validateEgressDestination(new URL("https://10.0.0.1/api"))).toThrow();
    expect(() => validateEgressDestination(new URL("https://172.16.0.1/api"))).toThrow();
    expect(() => validateEgressDestination(new URL("https://192.168.1.1/api"))).toThrow();
  });

  it("should block metadata endpoints", () => {
    expect(() => validateEgressDestination(new URL("https://169.254.169.254/latest/meta-data/"))).toThrow();
    expect(() => validateEgressDestination(new URL("https://metadata.google.internal/computeMetadata/v1/"))).toThrow();
  });

  it("should block 0.0.0.0", () => {
    expect(() => validateEgressDestination(new URL("https://0.0.0.0/api"))).toThrow();
  });

  it("should block IPv6 loopback", () => {
    expect(() => validateEgressDestination(new URL("https://[::1]/api"))).toThrow();
  });
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `pnpm test test/unit/ssrf-guard.test.ts`
Expected: FAIL -- module not found.

- [ ] **Step 3: Implement `src/security/ssrf-guard.ts`**

```typescript
import { EgressError } from "../errors";

const BLOCKED_HOSTS = new Set([
  "localhost",
  "metadata.google.internal",
]);

/**
 * Check if a hostname is an IP address matching blocked CIDR ranges.
 * Covers: 127.0.0.0/8, 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16,
 *         169.254.0.0/16, 0.0.0.0/8, ::1
 */
function isBlockedIP(hostname: string): boolean {
  // IPv6 loopback
  if (hostname === "[::1]" || hostname === "::1") {
    return true;
  }

  // Parse IPv4
  const parts = hostname.replace(/^\[|\]$/g, "").split(".");
  if (parts.length !== 4) {
    return false; // Not an IPv4 literal -- hostname will be checked separately
  }

  const octets = parts.map(Number);
  if (octets.some((o) => Number.isNaN(o) || o < 0 || o > 255)) {
    return false;
  }

  const [a, b] = octets;

  // 0.0.0.0/8
  if (a === 0) return true;
  // 127.0.0.0/8
  if (a === 127) return true;
  // 10.0.0.0/8
  if (a === 10) return true;
  // 172.16.0.0/12
  if (a === 172 && b !== undefined && b >= 16 && b <= 31) return true;
  // 192.168.0.0/16
  if (a === 192 && b === 168) return true;
  // 169.254.0.0/16 (link-local + metadata)
  if (a === 169 && b === 254) return true;

  return false;
}

export function validateEgressDestination(url: URL): void {
  if (url.protocol !== "https:") {
    throw new EgressError(`Only HTTPS destinations allowed, got ${url.protocol}`);
  }

  const hostname = url.hostname.toLowerCase();

  if (BLOCKED_HOSTS.has(hostname)) {
    throw new EgressError(`Blocked host: ${hostname}`);
  }

  if (isBlockedIP(hostname)) {
    throw new EgressError(`Blocked IP range: ${hostname}`);
  }
}
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `pnpm test test/unit/ssrf-guard.test.ts`
Expected: All tests PASS.

- [ ] **Step 5: Commit**

```bash
git add src/security/ssrf-guard.ts test/unit/ssrf-guard.test.ts
git commit -m "feat: SSRF guard blocks private IPs and metadata endpoints (Invariant #8)

Blocks: localhost, 10/8, 172.16/12, 192.168/16, 169.254/16, 0/8, ::1.
Blocks metadata.google.internal. Enforces HTTPS-only."
```

---

## Task 6: Network Policy (Invariant #8)

**Files:**
- Create: `src/security/network-policy.ts`
- Create: `test/unit/network-policy.test.ts`

- [ ] **Step 1: Write failing tests**

Create `test/unit/network-policy.test.ts`:

```typescript
import { describe, expect, it } from "vitest";
import {
  DEFAULT_NETWORK_POLICY,
  validateNetworkPolicy,
} from "../../src/security/network-policy";

describe("Network Policy", () => {
  it("should allow atlassian.net domains", () => {
    expect(() =>
      validateNetworkPolicy(new URL("https://mycompany.atlassian.net/rest/api/3/search"), DEFAULT_NETWORK_POLICY)
    ).not.toThrow();
  });

  it("should allow googleapis.com domains", () => {
    expect(() =>
      validateNetworkPolicy(new URL("https://www.googleapis.com/calendar/v3/events"), DEFAULT_NETWORK_POLICY)
    ).not.toThrow();
  });

  it("should allow api.granola.ai", () => {
    expect(() =>
      validateNetworkPolicy(new URL("https://api.granola.ai/v1/meetings"), DEFAULT_NETWORK_POLICY)
    ).not.toThrow();
  });

  it("should allow api.search.brave.com", () => {
    expect(() =>
      validateNetworkPolicy(new URL("https://api.search.brave.com/res/v1/web/search"), DEFAULT_NETWORK_POLICY)
    ).not.toThrow();
  });

  it("should allow api.telegram.org", () => {
    expect(() =>
      validateNetworkPolicy(new URL("https://api.telegram.org/bot123/sendMessage"), DEFAULT_NETWORK_POLICY)
    ).not.toThrow();
  });

  it("should allow gateway.ai.cloudflare.com", () => {
    expect(() =>
      validateNetworkPolicy(new URL("https://gateway.ai.cloudflare.com/v1/account/gateway/openai/chat/completions"), DEFAULT_NETWORK_POLICY)
    ).not.toThrow();
  });

  it("should block unlisted domains", () => {
    expect(() =>
      validateNetworkPolicy(new URL("https://evil.com/steal-data"), DEFAULT_NETWORK_POLICY)
    ).toThrow("not in allowed domains");
  });

  it("should block unlisted subdomains of non-wildcarded domains", () => {
    expect(() =>
      validateNetworkPolicy(new URL("https://evil.telegram.org/something"), DEFAULT_NETWORK_POLICY)
    ).toThrow("not in allowed domains");
  });

  it("should still apply SSRF guard on allowed domains", () => {
    // Even if somehow an allowed domain resolves to a private IP,
    // the SSRF guard should catch it. This tests the integration.
    expect(() =>
      validateNetworkPolicy(new URL("https://127.0.0.1/api"), DEFAULT_NETWORK_POLICY)
    ).toThrow();
  });

  it("should support custom policy with different allowed domains", () => {
    const customPolicy = {
      allowedDomains: ["custom.example.com"],
      deniedDomains: [],
      deniedPatterns: [],
    };
    expect(() =>
      validateNetworkPolicy(new URL("https://custom.example.com/api"), customPolicy)
    ).not.toThrow();
    expect(() =>
      validateNetworkPolicy(new URL("https://api.telegram.org/bot/send"), customPolicy)
    ).toThrow("not in allowed domains");
  });
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `pnpm test test/unit/network-policy.test.ts`
Expected: FAIL -- module not found.

- [ ] **Step 3: Implement `src/security/network-policy.ts`**

```typescript
import type { NetworkPolicyConfig } from "../types";
import { EgressError } from "../errors";
import { validateEgressDestination } from "./ssrf-guard";

/**
 * Default allowed domains for Worker egress proxying.
 * These are the external services the Worker can reach on behalf of containers.
 */
export const DEFAULT_NETWORK_POLICY: NetworkPolicyConfig = {
  allowedDomains: [
    // Atlassian (Jira) -- subdomain wildcard via endsWith
    "atlassian.net",
    // Google APIs (Calendar, OAuth, etc.)
    "googleapis.com",
    // Granola meeting notes API
    "api.granola.ai",
    // Brave Search API
    "api.search.brave.com",
    // Telegram Bot API
    "api.telegram.org",
    // Cloudflare AI Gateway (LLM proxy target)
    "gateway.ai.cloudflare.com",
  ],
  deniedDomains: [],
  deniedPatterns: [],
};

/**
 * Check if a hostname matches an allowed domain.
 * Supports exact match and subdomain wildcard (e.g., "atlassian.net"
 * matches "mycompany.atlassian.net").
 */
function isDomainAllowed(hostname: string, allowedDomains: readonly string[]): boolean {
  return allowedDomains.some((domain) => {
    return hostname === domain || hostname.endsWith(`.${domain}`);
  });
}

/**
 * Validate a URL against the network policy.
 * First runs SSRF guard (private IPs, metadata), then checks domain allowlist.
 */
export function validateNetworkPolicy(url: URL, policy: NetworkPolicyConfig): void {
  // SSRF guard first -- blocks private IPs, metadata, non-HTTPS
  validateEgressDestination(url);

  const hostname = url.hostname.toLowerCase();

  // Check denied domains
  if (policy.deniedDomains.some((d) => hostname === d || hostname.endsWith(`.${d}`))) {
    throw new EgressError(`Domain explicitly denied: ${hostname}`);
  }

  // Check denied patterns
  if (policy.deniedPatterns.some((p) => p.test(hostname))) {
    throw new EgressError(`Domain matches denied pattern: ${hostname}`);
  }

  // Check allowed domains
  if (!isDomainAllowed(hostname, policy.allowedDomains)) {
    throw new EgressError(`Domain ${hostname} not in allowed domains`);
  }
}
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `pnpm test test/unit/network-policy.test.ts`
Expected: All tests PASS.

- [ ] **Step 5: Commit**

```bash
git add src/security/network-policy.ts test/unit/network-policy.test.ts
git commit -m "feat: network policy with domain allowlist (Invariant #8)

Allowed: atlassian.net, googleapis.com, api.granola.ai,
api.search.brave.com, api.telegram.org, gateway.ai.cloudflare.com.
SSRF guard applied before domain check. Unlisted domains blocked."
```

---

## Task 7: Middleware Stack (Invariants #2, #6 + JWT)

**Files:**
- Create: `src/middleware/request-id.ts`
- Create: `src/middleware/audit.ts`
- Create: `src/services/audit-logger.ts`
- Create: `src/middleware/policy-freeze.ts`
- Create: `src/middleware/jwt-validation.ts`
- Create: `test/unit/audit-logger.test.ts`
- Create: `test/unit/policy-freeze.test.ts`
- Create: `test/integration/audit-logging.test.ts`
- Modify: `src/worker.ts`

### Step Group A: Request ID Middleware

- [ ] **Step 1: Implement `src/middleware/request-id.ts`**

```typescript
import type { MiddlewareHandler } from "hono";

declare module "hono" {
  interface ContextVariableMap {
    requestId: string;
  }
}

export const requestIdMiddleware: MiddlewareHandler = async (c, next) => {
  const id = crypto.randomUUID();
  c.set("requestId", id);
  c.header("X-Request-Id", id);
  await next();
};
```

### Step Group B: Audit Logger + Audit Middleware (Invariant #2)

- [ ] **Step 2: Write failing tests for audit-logger**

Create `test/unit/audit-logger.test.ts`:

```typescript
import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { AuditLogger } from "../../src/services/audit-logger";

describe("AuditLogger", () => {
  it("should insert an audit entry into D1", async () => {
    const logger = new AuditLogger(env.DB);
    await logger.log({
      request_id: "test-req-001",
      action: "egress_call",
      actor: "container",
      details: JSON.stringify({ url: "https://api.telegram.org/bot/sendMessage" }),
    });

    const row = await env.DB.prepare(
      "SELECT * FROM audit_log WHERE request_id = ?"
    ).bind("test-req-001").first();

    expect(row).toBeTruthy();
    expect(row!.action).toBe("egress_call");
    expect(row!.actor).toBe("container");
  });

  it("should auto-populate timestamp", async () => {
    const logger = new AuditLogger(env.DB);
    await logger.log({
      request_id: "test-req-002",
      action: "llm_proxy",
      actor: "worker",
      details: "{}",
    });

    const row = await env.DB.prepare(
      "SELECT timestamp FROM audit_log WHERE request_id = ?"
    ).bind("test-req-002").first<{ timestamp: string }>();

    expect(row?.timestamp).toBeTruthy();
  });
});
```

- [ ] **Step 3: Run tests to verify they fail**

Run: `pnpm test test/unit/audit-logger.test.ts`
Expected: FAIL -- module not found.

- [ ] **Step 4: Implement `src/services/audit-logger.ts`**

```typescript
import type { AuditEntry } from "../types";

export class AuditLogger {
  constructor(private db: D1Database) {}

  async log(entry: AuditEntry): Promise<void> {
    await this.db
      .prepare(
        "INSERT INTO audit_log (request_id, action, actor, details) VALUES (?, ?, ?, ?)"
      )
      .bind(entry.request_id, entry.action, entry.actor, entry.details)
      .run();
  }
}
```

- [ ] **Step 5: Run audit-logger tests**

Run: `pnpm test test/unit/audit-logger.test.ts`
Expected: PASS.

- [ ] **Step 6: Implement `src/middleware/audit.ts`**

```typescript
import type { MiddlewareHandler } from "hono";
import type { Env } from "../types";
import { AuditLogger } from "../services/audit-logger";

export const auditMiddleware: MiddlewareHandler<{ Bindings: Env }> = async (c, next) => {
  const requestId = c.get("requestId");
  const logger = new AuditLogger(c.env.DB);

  await logger.log({
    request_id: requestId,
    action: "request",
    actor: "worker",
    details: JSON.stringify({
      method: c.req.method,
      path: c.req.path,
    }),
  });

  await next();
};
```

### Step Group C: Policy Freeze Middleware (Invariant #6)

- [ ] **Step 7: Write failing tests for policy-freeze**

Create `test/unit/policy-freeze.test.ts`:

```typescript
import { describe, expect, it } from "vitest";
import { createPolicyFreezeMiddleware } from "../../src/middleware/policy-freeze";
import type { PolicyConfig } from "../../src/types";

describe("Policy Freeze", () => {
  it("should freeze policy config on first call", () => {
    const { getPolicy, freeze } = createPolicyFreezeMiddleware();
    const config: PolicyConfig = {
      networkPolicy: {
        allowedDomains: ["api.telegram.org"],
        deniedDomains: [],
        deniedPatterns: [],
      },
      confirmationPolicy: {
        alwaysConfirm: ["jira.createIssue"],
        neverConfirm: [],
      },
      credentialBindings: [],
      blockedCategories: ["filesystem_write"],
    };

    freeze(config);
    const frozen = getPolicy();

    expect(frozen).toBeTruthy();
    expect(Object.isFrozen(frozen)).toBe(true);
  });

  it("should reject mutation of frozen config", () => {
    const { freeze, getPolicy } = createPolicyFreezeMiddleware();
    freeze({
      networkPolicy: {
        allowedDomains: [],
        deniedDomains: [],
        deniedPatterns: [],
      },
      confirmationPolicy: {
        alwaysConfirm: [],
        neverConfirm: [],
      },
      credentialBindings: [],
      blockedCategories: [],
    });

    const policy = getPolicy()!;
    expect(() => {
      (policy as any).blockedCategories = ["hacked"];
    }).toThrow();
  });

  it("should return same config on subsequent calls", () => {
    const { freeze, getPolicy } = createPolicyFreezeMiddleware();
    const config: PolicyConfig = {
      networkPolicy: {
        allowedDomains: [],
        deniedDomains: [],
        deniedPatterns: [],
      },
      confirmationPolicy: {
        alwaysConfirm: [],
        neverConfirm: [],
      },
      credentialBindings: [],
      blockedCategories: [],
    };

    freeze(config);
    const first = getPolicy();

    // Attempt to freeze again with different config -- should be ignored
    freeze({
      networkPolicy: {
        allowedDomains: ["evil.com"],
        deniedDomains: [],
        deniedPatterns: [],
      },
      confirmationPolicy: {
        alwaysConfirm: [],
        neverConfirm: [],
      },
      credentialBindings: [],
      blockedCategories: ["everything"],
    });
    const second = getPolicy();

    expect(first).toBe(second);
  });
});
```

- [ ] **Step 8: Run tests to verify they fail**

Run: `pnpm test test/unit/policy-freeze.test.ts`
Expected: FAIL -- module not found.

- [ ] **Step 9: Implement `src/middleware/policy-freeze.ts`**

Exports a factory so tests can create isolated instances (no module-level singletons):

```typescript
import type { MiddlewareHandler } from "hono";
import type { Env, PolicyConfig } from "../types";
import { DEFAULT_NETWORK_POLICY } from "../security/network-policy";

export function createPolicyFreezeMiddleware() {
  let frozen = false;
  let policyConfig: Readonly<PolicyConfig> | null = null;

  function freeze(config: PolicyConfig): void {
    if (frozen) return;
    policyConfig = Object.freeze({
      networkPolicy: Object.freeze(config.networkPolicy),
      confirmationPolicy: Object.freeze(config.confirmationPolicy),
      credentialBindings: Object.freeze(config.credentialBindings),
      blockedCategories: Object.freeze(config.blockedCategories),
    });
    frozen = true;
  }

  function getPolicy(): Readonly<PolicyConfig> | null {
    return policyConfig;
  }

  const middleware: MiddlewareHandler<{ Bindings: Env }> = async (c, next) => {
    if (!frozen) {
      freeze({
        networkPolicy: DEFAULT_NETWORK_POLICY,
        confirmationPolicy: {
          alwaysConfirm: [],
          neverConfirm: [],
        },
        credentialBindings: [],
        blockedCategories: [],
      });
    }
    c.set("policy" as any, policyConfig);
    await next();
  };

  return { middleware, freeze, getPolicy };
}
```

- [ ] **Step 10: Run policy-freeze tests**

Run: `pnpm test test/unit/policy-freeze.test.ts`
Expected: All tests PASS.

### Step Group D: JWT Validation Middleware

- [ ] **Step 11: Implement `src/middleware/jwt-validation.ts`**

Validates CF Access JWT from the `CF-Access-Jwt-Assertion` header. In Wave 1 this is a placeholder that extracts claims without cryptographic verification (full JWKS validation is Wave 2 when deployed behind CF Access).

```typescript
import type { MiddlewareHandler } from "hono";
import type { Env, JwtClaims } from "../types";
import { AuthenticationError } from "../errors";

declare module "hono" {
  interface ContextVariableMap {
    userId: string;
    jwtClaims: JwtClaims | null;
  }
}

/**
 * JWT validation middleware for Cloudflare Access.
 *
 * In development (ENVIRONMENT=development), allows requests without JWT
 * and sets userId to "dev-user".
 *
 * In production, requires CF-Access-Jwt-Assertion header and extracts claims.
 * Full JWKS signature verification is a Wave 2 enhancement.
 */
export const jwtValidationMiddleware: MiddlewareHandler<{ Bindings: Env }> = async (c, next) => {
  const jwtHeader = c.req.header("CF-Access-Jwt-Assertion");

  if (!jwtHeader) {
    if (c.env.ENVIRONMENT === "development") {
      c.set("userId", "dev-user");
      c.set("jwtClaims", null);
      await next();
      return;
    }
    throw new AuthenticationError("Missing CF-Access-Jwt-Assertion header");
  }

  // Decode JWT payload (base64url) without signature verification.
  // Full JWKS verification added in Wave 2 when deployed behind CF Access.
  try {
    const parts = jwtHeader.split(".");
    if (parts.length !== 3) {
      throw new AuthenticationError("Malformed JWT: expected 3 parts");
    }

    const payload = JSON.parse(
      atob(parts[1]!.replace(/-/g, "+").replace(/_/g, "/"))
    ) as JwtClaims;

    // Check expiry
    const now = Math.floor(Date.now() / 1000);
    if (payload.exp && payload.exp < now) {
      throw new AuthenticationError("JWT expired");
    }

    c.set("userId", payload.sub || payload.email || "unknown");
    c.set("jwtClaims", payload);
  } catch (err) {
    if (err instanceof AuthenticationError) throw err;
    throw new AuthenticationError("Invalid JWT");
  }

  await next();
};
```

### Step Group E: Wire Everything + Integration Test

- [ ] **Step 12: Write integration test for audit logging**

Create `test/integration/audit-logging.test.ts`:

```typescript
import { env, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";

describe("Audit logging integration", () => {
  it("should log requests to /api/* endpoints", async () => {
    const response = await SELF.fetch("https://worker.test/api/health");
    expect(response.status).toBe(200);

    // Check audit_log has an entry
    const row = await env.DB.prepare(
      "SELECT * FROM audit_log WHERE action = 'request' ORDER BY id DESC LIMIT 1"
    ).first();

    expect(row).toBeTruthy();
    expect(row!.actor).toBe("worker");
    const details = JSON.parse(row!.details as string);
    expect(details.method).toBe("GET");
    expect(details.path).toBe("/api/health");
  });

  it("should include X-Request-Id header in response", async () => {
    const response = await SELF.fetch("https://worker.test/api/health");
    const requestId = response.headers.get("X-Request-Id");
    expect(requestId).toBeTruthy();
    expect(requestId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
    );
  });
});
```

- [ ] **Step 13: Wire all middleware into worker.ts**

Update `src/worker.ts`:

```typescript
import { Hono } from "hono";
import type { Env } from "./types";
import { requestIdMiddleware } from "./middleware/request-id";
import { auditMiddleware } from "./middleware/audit";
import { createPolicyFreezeMiddleware } from "./middleware/policy-freeze";
import { jwtValidationMiddleware } from "./middleware/jwt-validation";

const app = new Hono<{ Bindings: Env }>();

// Global middleware
app.use("*", requestIdMiddleware);

// API middleware stack
app.use("/api/*", jwtValidationMiddleware);
app.use("/api/*", auditMiddleware);
const { middleware: policyFreezeMiddleware } = createPolicyFreezeMiddleware();
app.use("/api/*", policyFreezeMiddleware);

// Routes (health endpoint -- replaced in Task 8)
app.get("/api/health", (c) => {
  return c.json({ status: "ok" });
});

export default {
  fetch: app.fetch,
  scheduled: async (_event: ScheduledEvent, _env: Env, _ctx: ExecutionContext) => {
    // Scheduled tasks -- implemented in Wave 3
  },
};
```

- [ ] **Step 14: Run all tests**

Run: `pnpm test`
Expected: All tests PASS.

- [ ] **Step 15: Run typecheck**

Run: `pnpm typecheck`
Expected: No errors.

- [ ] **Step 16: Commit**

```bash
git add src/middleware/ src/services/audit-logger.ts src/worker.ts test/unit/audit-logger.test.ts test/unit/policy-freeze.test.ts test/integration/audit-logging.test.ts
git commit -m "feat: middleware stack -- request ID, JWT, audit, policy freeze

Request ID: UUID per request via crypto.randomUUID() (Invariant #2).
JWT: CF Access JWT extraction, dev bypass (Zero Trust).
Audit: D1 audit_log insert per /api/* request (Invariant #2).
Policy Freeze: Object.freeze() on first request (Invariant #6).
Middleware order: requestId -> jwt -> audit -> policyFreeze -> routes."
```

---

## Task 8: Health Endpoint + Worker Assembly

**Files:**
- Create: `src/handlers/health.ts`
- Create: `test/integration/health.test.ts`
- Modify: `src/worker.ts` (final assembly with route stubs)

- [ ] **Step 1: Create `src/handlers/health.ts`**

```typescript
import type { Context } from "hono";
import type { Env } from "../types";

const WORKER_VERSION = "0.1.0";
const startedAt = Date.now();

export async function healthHandler(c: Context<{ Bindings: Env }>) {
  const uptimeMs = Date.now() - startedAt;
  return c.json({
    status: "ok",
    version: WORKER_VERSION,
    environment: c.env.ENVIRONMENT,
    uptime_seconds: Math.floor(uptimeMs / 1000),
    timestamp: new Date().toISOString(),
  });
}
```

- [ ] **Step 2: Write integration test**

Create `test/integration/health.test.ts`:

```typescript
import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";

describe("GET /api/health", () => {
  it("should return 200 with status ok", async () => {
    const response = await SELF.fetch("https://worker.test/api/health");
    expect(response.status).toBe(200);

    const body = await response.json() as {
      status: string;
      version: string;
      environment: string;
      uptime_seconds: number;
      timestamp: string;
    };
    expect(body.status).toBe("ok");
    expect(body.version).toBeTruthy();
    expect(body.environment).toBeTruthy();
    expect(body.uptime_seconds).toBeGreaterThanOrEqual(0);
    expect(body.timestamp).toBeTruthy();
  });

  it("should include X-Request-Id header", async () => {
    const response = await SELF.fetch("https://worker.test/api/health");
    expect(response.headers.get("X-Request-Id")).toBeTruthy();
  });
});

describe("Wave 2 route stubs", () => {
  it("POST /api/mcp should return 501", async () => {
    const response = await SELF.fetch("https://worker.test/api/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(response.status).toBe(501);
    const body = await response.json() as { error: string };
    expect(body.error).toContain("Not Implemented");
  });

  it("POST /api/sandbox/llm should return 501", async () => {
    const response = await SELF.fetch("https://worker.test/api/sandbox/llm", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(response.status).toBe(501);
  });

  it("POST /api/telegram/webhook should return 501", async () => {
    const response = await SELF.fetch("https://worker.test/api/telegram/webhook", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(response.status).toBe(501);
  });
});
```

- [ ] **Step 3: Assemble final `src/worker.ts`**

```typescript
import { Hono } from "hono";
import type { Env } from "./types";
import { requestIdMiddleware } from "./middleware/request-id";
import { jwtValidationMiddleware } from "./middleware/jwt-validation";
import { auditMiddleware } from "./middleware/audit";
import { createPolicyFreezeMiddleware } from "./middleware/policy-freeze";
import { healthHandler } from "./handlers/health";

const app = new Hono<{ Bindings: Env }>();

// Global middleware
app.use("*", requestIdMiddleware);

// API middleware stack
app.use("/api/*", jwtValidationMiddleware);
app.use("/api/*", auditMiddleware);
const { middleware: policyFreezeMiddleware } = createPolicyFreezeMiddleware();
app.use("/api/*", policyFreezeMiddleware);

// Routes
app.get("/api/health", healthHandler);

// Wave 2 route stubs -- return 501 Not Implemented
const notImplemented = (c: any) =>
  c.json({ error: "Not Implemented -- available in Wave 2" }, 501);

app.post("/api/mcp", notImplemented);
app.post("/api/sandbox/llm", notImplemented);
app.post("/api/sandbox/google-auth", notImplemented);
app.post("/api/telegram/webhook", notImplemented);

export default {
  fetch: app.fetch,
  scheduled: async (_event: ScheduledEvent, _env: Env, _ctx: ExecutionContext) => {
    // Scheduled tasks -- implemented in Wave 3
  },
};
```

- [ ] **Step 4: Run all tests**

Run: `pnpm test`
Expected: All tests PASS.

- [ ] **Step 5: Run full quality check**

Run: `pnpm typecheck && pnpm lint && pnpm format:check`
Expected: No errors.

- [ ] **Step 6: Commit**

```bash
git add src/handlers/health.ts test/integration/health.test.ts src/worker.ts
git commit -m "feat: health endpoint and final worker assembly

GET /api/health returns status, version, environment, uptime, timestamp.
Route stubs for Wave 2: POST /api/mcp, /api/sandbox/llm,
/api/sandbox/google-auth, /api/telegram/webhook (all 501).
Worker wired: requestId -> jwt -> audit -> policyFreeze -> routes."
```

---

## Task 9: Verify Wave 1 Complete

- [ ] **Step 1: Run full test suite**

Run: `pnpm test -- --reporter=verbose`
Expected: All tests pass. Count should be ~20+ tests across unit and integration.

- [ ] **Step 2: Run dev server and manual smoke test**

Run: `pnpm dev`

Test: `curl -s http://localhost:8787/api/health | jq .`

Expected:
```json
{
  "status": "ok",
  "version": "0.1.0",
  "environment": "development",
  "uptime_seconds": 0,
  "timestamp": "2026-03-17T..."
}
```

Verify `X-Request-Id` header: `curl -si http://localhost:8787/api/health | grep X-Request-Id`

Verify 501 stubs: `curl -s -X POST http://localhost:8787/api/mcp | jq .`
Expected: `{"error":"Not Implemented -- available in Wave 2"}`

- [ ] **Step 3: Run quality gates**

Run: `pnpm typecheck && pnpm lint && pnpm format:check`
Expected: All clean.

- [ ] **Step 4: Verify no Slack references**

Run: `grep -ri slack src/ test/ migrations/ wrangler.toml`
Expected: No matches. All messaging references should be Telegram.

- [ ] **Step 5: Review file tree**

Run: `find src test migrations -type f | sort`

Expected output matches the File Structure section at the top of this plan.

- [ ] **Step 6: Security invariant coverage check**

Verify these invariants are addressed in Wave 1:

| # | Invariant | Wave 1 Module | Status |
|---|-----------|--------------|--------|
| 1 | No credentials in agent-visible output | `credential-filter.ts` | Covered |
| 2 | All tool calls audited | `audit.ts` + `audit-logger.ts` | Covered |
| 5 | No credentials in memory | `credential-filter.ts` (reused for memory writes in W2) | Foundation |
| 6 | Policy frozen at startup | `policy-freeze.ts` | Covered |
| 7 | Tamper-evident audit | D1 schema (`prev_hash`, `entry_hash` columns) | Schema ready |
| 8 | SSRF blocked | `ssrf-guard.ts` + `network-policy.ts` | Covered |

- [ ] **Step 7: Final commit (if any changes)**

Only commit if quality gates required formatting fixes.
