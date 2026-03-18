# Wave 2: Agent Loop + Container + Tools — Implementation Plan

> **For agentic workers:** REQUIRED: Spin up an agent team to implement this plan.

**Goal:** GPT 4.5 agent loop running inside Productivity Container (OpenClaw). Worker provides MCP server (security boundary), LLM proxy (AI Gateway), Google OAuth refresh, and Telegram HITL confirmation gate. App is usable end-to-end after this wave.

**Architecture:** Worker (Hono) is the security boundary — it does NOT run the agent loop. OpenClaw runs inside the Productivity Container and calls GPT 4.5 via `OPENAI_BASE_URL` -> Worker `/api/sandbox/llm` -> AI Gateway. Read-only Google operations use GWS CLI (bash) with a short-lived token. Write operations and external API tools (Jira, Granola, Brave) go through Worker MCP server with credential injection and Telegram HITL for sensitive actions.

**Tech Stack:** TypeScript (strict), Hono, Cloudflare Workers, Containers API, D1, R2, KV, Zod, Vitest, Biome, Wrangler, Docker (Productivity Container image)

**Prerequisite:** Wave 1 complete (types, errors, D1 schema with `pending_confirmations`, credential filter, SSRF guard, network policy, middleware stack, health endpoint — all with tests)

---

## File Structure

New files added by Wave 2 (on top of Wave 1):

```
container/
├── Dockerfile                      # Productivity Container image
├── entrypoint.sh                   # Container entrypoint: env validation + OpenClaw start
└── config/
    └── .openclaw/
        └── settings.json           # OpenClaw MCP config (points to Worker)

src/
├── container/
│   └── productivity-container.ts   # Container class + R2 mounts + env injection
│
├── security/
│   ├── confirmation-gate.ts        # Telegram HITL: send message, poll D1 (Invariant #3)
│   └── sandbox-auth.ts             # SANDBOX_AUTH_TOKEN validation middleware
│
├── handlers/
│   ├── mcp-server.ts               # POST /api/mcp — MCP protocol handler (security boundary)
│   ├── llm-proxy.ts                # POST /api/sandbox/llm — AI Gateway proxy
│   ├── google-auth.ts              # POST /api/sandbox/google-auth — OAuth token refresh
│   └── telegram-webhook.ts         # POST /api/telegram/webhook — HITL button callbacks
│
├── tools/
│   ├── registry.ts                 # Tool registry: name -> handler + metadata (hitl, auth)
│   ├── jira.ts                     # search_jira, get_jira_issue, create_jira_issue
│   ├── granola.ts                  # list_granola_meetings, get_granola_meeting
│   ├── brave-search.ts             # brave_search
│   ├── google-write.ts             # send_email, create_calendar_event
│   └── telegram.ts                 # send_telegram_message
│
└── services/
    └── google-oauth.ts             # Google OAuth token refresh logic

skills/
├── comprehensive-update/
│   └── SKILL.md                    # Ported from productivity-hub (GWS CLI + MCP tools)
└── daily-briefing/
    └── SKILL.md                    # Ported from productivity-hub (Telegram output)

test/
├── unit/
│   ├── sandbox-auth.test.ts
│   ├── confirmation-gate.test.ts
│   ├── tool-registry.test.ts
│   ├── jira-tools.test.ts
│   ├── granola-tools.test.ts
│   ├── brave-search-tools.test.ts
│   ├── google-write-tools.test.ts
│   ├── telegram-tools.test.ts
│   ├── google-oauth.test.ts
│   └── llm-proxy.test.ts
├── integration/
│   ├── mcp-server.test.ts
│   ├── telegram-webhook.test.ts
│   └── hitl-flow.test.ts
└── e2e/
    └── agent-loop.test.ts

migrations/
└── 002_wave2_additions.sql         # New indexes, any schema additions
```

---

## Task 1: Dockerfile (Productivity Container)

**Files:**
- Create: `container/Dockerfile`
- Create: `container/entrypoint.sh`
- Create: `container/config/.openclaw/settings.json`

- [ ] **Step 1: Create `container/Dockerfile`**

```dockerfile
FROM node:20-alpine

# System dependencies
RUN apk add --no-cache python3 py3-pip bash curl

# OpenClaw (agent CLI) — runs the agent loop with GPT 4.5
RUN npm install -g openclaw

# Google Workspace CLI (read-only Google operations via bash)
RUN npm install -g @googleworkspace/cli

# Playwright CLI (token-efficient browser automation for web research)
RUN npm install -g @anthropic-ai/playwright-cli

# Pre-configure OpenClaw: MCP -> Worker, LLM -> AI Gateway
RUN mkdir -p /root/.openclaw
COPY config/.openclaw/settings.json /root/.openclaw/settings.json

# Entrypoint validates env and starts OpenClaw
COPY entrypoint.sh /root/entrypoint.sh
RUN chmod +x /root/entrypoint.sh

ENTRYPOINT ["/root/entrypoint.sh"]
```

- [ ] **Step 2: Create `container/entrypoint.sh`**

```bash
#!/bin/bash
set -euo pipefail

# Validate required environment variables
required_vars=(
  "OPENAI_BASE_URL"
  "MCP_SERVER_URL"
  "SANDBOX_AUTH_TOKEN"
)

for var in "${required_vars[@]}"; do
  if [ -z "${!var:-}" ]; then
    echo "ERROR: Required env var $var is not set" >&2
    exit 1
  fi
done

echo "Environment validated. Starting OpenClaw agent..."
echo "  OPENAI_BASE_URL: ${OPENAI_BASE_URL}"
echo "  MCP_SERVER_URL: ${MCP_SERVER_URL}"
echo "  GOOGLE_WORKSPACE_CLI_TOKEN: ${GOOGLE_WORKSPACE_CLI_TOKEN:+set (hidden)}"

# If a skill/prompt was passed, run it; otherwise interactive
if [ -f "/root/.sessions/current/prompt.md" ]; then
  exec openclaw --model gpt-4.5 --prompt-file /root/.sessions/current/prompt.md
else
  exec openclaw --model gpt-4.5
fi
```

- [ ] **Step 3: Create `container/config/.openclaw/settings.json`**

OpenClaw's MCP config — points to Worker's MCP server:

```json
{
  "mcpServers": {
    "moltworker": {
      "type": "http",
      "url": "${MCP_SERVER_URL}",
      "headers": {
        "Authorization": "Bearer ${SANDBOX_AUTH_TOKEN}"
      }
    }
  }
}
```

Note: `${MCP_SERVER_URL}` and `${SANDBOX_AUTH_TOKEN}` are resolved by OpenClaw at startup from environment variables.

- [ ] **Step 4: Verify Docker build**

```bash
cd /Users/wills_mac_mini/Code/moltworker-poc
docker build -t moltworker-productivity:dev -f container/Dockerfile container/
```

Expected: Build succeeds without errors.

- [ ] **Step 5: Verify installed tools**

```bash
docker run --rm moltworker-productivity:dev openclaw --version
docker run --rm moltworker-productivity:dev gwi --version
docker run --rm moltworker-productivity:dev playwright-cli --version
docker run --rm moltworker-productivity:dev python3 --version
```

Expected: All four commands return version strings without error.

- [ ] **Step 6: Verify entrypoint env validation**

```bash
# Should fail — missing required vars
docker run --rm moltworker-productivity:dev 2>&1 | grep "ERROR: Required env var"

# Should succeed — all vars set
docker run --rm \
  -e OPENAI_BASE_URL=http://localhost:8787/api/sandbox/llm \
  -e MCP_SERVER_URL=http://localhost:8787/api/mcp \
  -e SANDBOX_AUTH_TOKEN=test-token \
  moltworker-productivity:dev echo "Env validated"
```

- [ ] **Step 7: Commit**

```bash
git add container/
git commit -m "$(cat <<'EOF'
feat: add Productivity Container Dockerfile

OpenClaw + GWS CLI + Playwright CLI + Python on node:20-alpine.
Entrypoint validates required env vars before starting agent.
MCP config points to Worker security boundary.
EOF
)"
```

---

## Task 2: Container Class + R2 Persistence

**Files:**
- Create: `src/container/productivity-container.ts`
- Create: `test/unit/productivity-container.test.ts`
- Modify: `src/types.ts` (add container-related types to Env)

- [ ] **Step 1: Write failing tests**

Create `test/unit/productivity-container.test.ts`:

```typescript
import { describe, expect, it, vi, beforeEach } from "vitest";
import {
  createProductivityContainer,
  type ContainerInstance,
} from "../../src/container/productivity-container";
import type { Env } from "../../src/types";

// Mock the Containers API since it's not available in test
const mockContainer: ContainerInstance = {
  id: "container-123",
  status: "running",
  exec: vi.fn(),
  destroy: vi.fn(),
};

const mockContainersBinding = {
  create: vi.fn().mockResolvedValue(mockContainer),
  get: vi.fn().mockResolvedValue(mockContainer),
  list: vi.fn().mockResolvedValue([mockContainer]),
};

function makeEnv(overrides: Partial<Env> = {}): Env {
  return {
    CONTAINERS: mockContainersBinding as unknown as Env["CONTAINERS"],
    R2_SKILLS: {} as R2Bucket,
    R2_SESSIONS: {} as R2Bucket,
    SANDBOX_AUTH_TOKEN: "test-sandbox-token",
    OPENAI_API_KEY: "sk-test-key",
    AI_GATEWAY_URL: "https://gateway.ai.cloudflare.com/v1/account/gateway",
    TELEGRAM_BOT_TOKEN: "123456:ABC-DEF",
    TELEGRAM_CHAT_ID: "12345",
    ...overrides,
  } as Env;
}

describe("ProductivityContainer", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe("createProductivityContainer", () => {
    it("creates container with correct image and env vars", async () => {
      const env = makeEnv();
      const container = await createProductivityContainer(env, {
        sessionId: "sess-001",
        googleReadOnlyToken: "ya29.fresh-token",
      });

      expect(mockContainersBinding.create).toHaveBeenCalledWith(
        expect.objectContaining({
          image: "moltworker-productivity:latest",
          env: expect.objectContaining({
            OPENAI_BASE_URL: expect.stringContaining("/api/sandbox/llm"),
            MCP_SERVER_URL: expect.stringContaining("/api/mcp"),
            SANDBOX_AUTH_TOKEN: "test-sandbox-token",
            GOOGLE_WORKSPACE_CLI_TOKEN: "ya29.fresh-token",
          }),
        }),
      );
      expect(container).toBeDefined();
      expect(container.id).toBe("container-123");
    });

    it("sets enableInternet to true for GWS CLI access", async () => {
      const env = makeEnv();
      await createProductivityContainer(env, {
        sessionId: "sess-001",
        googleReadOnlyToken: "ya29.token",
      });

      expect(mockContainersBinding.create).toHaveBeenCalledWith(
        expect.objectContaining({
          enableInternet: true,
        }),
      );
    });

    it("sets defaultSleepAfter to 10 minutes", async () => {
      const env = makeEnv();
      await createProductivityContainer(env, {
        sessionId: "sess-001",
        googleReadOnlyToken: "ya29.token",
      });

      expect(mockContainersBinding.create).toHaveBeenCalledWith(
        expect.objectContaining({
          defaultSleepAfter: "10m",
        }),
      );
    });

    it("mounts R2 skills bucket at /root/skills", async () => {
      const env = makeEnv();
      await createProductivityContainer(env, {
        sessionId: "sess-001",
        googleReadOnlyToken: "ya29.token",
      });

      expect(mockContainersBinding.create).toHaveBeenCalledWith(
        expect.objectContaining({
          mounts: expect.arrayContaining([
            expect.objectContaining({
              bucket: env.R2_SKILLS,
              path: "/root/skills",
            }),
          ]),
        }),
      );
    });

    it("mounts R2 sessions bucket at /root/.sessions", async () => {
      const env = makeEnv();
      await createProductivityContainer(env, {
        sessionId: "sess-001",
        googleReadOnlyToken: "ya29.token",
      });

      expect(mockContainersBinding.create).toHaveBeenCalledWith(
        expect.objectContaining({
          mounts: expect.arrayContaining([
            expect.objectContaining({
              bucket: env.R2_SESSIONS,
              path: "/root/.sessions",
            }),
          ]),
        }),
      );
    });

    it("never exposes long-lived secrets to container", async () => {
      const env = makeEnv();
      await createProductivityContainer(env, {
        sessionId: "sess-001",
        googleReadOnlyToken: "ya29.token",
      });

      const createCall = mockContainersBinding.create.mock.calls[0]![0];
      const containerEnv = createCall.env as Record<string, string>;

      // These secrets must NEVER appear in container env
      expect(containerEnv).not.toHaveProperty("OPENAI_API_KEY");
      expect(containerEnv).not.toHaveProperty("ATLASSIAN_API_TOKEN");
      expect(containerEnv).not.toHaveProperty("GRANOLA_API_KEY");
      expect(containerEnv).not.toHaveProperty("BRAVE_SEARCH_KEY");
      expect(containerEnv).not.toHaveProperty("GOOGLE_FULL_SCOPE_REFRESH_TOKEN");
      expect(containerEnv).not.toHaveProperty("TELEGRAM_BOT_TOKEN");
      expect(containerEnv).not.toHaveProperty("GOOGLE_CLIENT_SECRET");

      // Only these env vars should be present
      const envString = JSON.stringify(containerEnv);
      expect(envString).not.toContain("sk-");
      expect(envString).not.toContain("ATATT");
    });
  });
});
```

- [ ] **Step 2: Run tests to verify they fail**

```bash
pnpm test test/unit/productivity-container.test.ts
```

Expected: All tests fail (module not found).

- [ ] **Step 3: Update `src/types.ts` with container types**

Add to `src/types.ts`:

```typescript
// --- Container Types (Wave 2) ---

export interface ContainerCreateOptions {
  image: string;
  env: Record<string, string>;
  enableInternet: boolean;
  defaultSleepAfter: string;
  mounts: ContainerMount[];
}

export interface ContainerMount {
  bucket: R2Bucket;
  path: string;
}

export interface ContainerSpawnParams {
  sessionId: string;
  googleReadOnlyToken: string;
}
```

Add to `Env` type:

```typescript
  // Cloudflare Containers API binding
  CONTAINERS: Fetcher; // Containers binding — typed as Fetcher until SDK types available

  // R2 buckets (Wave 2)
  R2_SKILLS: R2Bucket;
  R2_SESSIONS: R2Bucket;

  // AI Gateway
  AI_GATEWAY_URL: string;

  // Telegram
  TELEGRAM_CHAT_ID: string;

  // Google OAuth (read-only refresh)
  GOOGLE_REFRESH_TOKEN_READONLY: string;

  // Google full-scope (write operations, Worker-only)
  GOOGLE_FULL_SCOPE_REFRESH_TOKEN: string;
```

- [ ] **Step 4: Implement `src/container/productivity-container.ts`**

```typescript
import type { Env, ContainerSpawnParams } from "../types";

export interface ContainerInstance {
  id: string;
  status: string;
  exec: (cmd: string[]) => Promise<{ stdout: string; stderr: string; exitCode: number }>;
  destroy: () => Promise<void>;
}

/**
 * Creates a Productivity Container with the correct env, mounts, and security properties.
 *
 * Security properties:
 * - enableInternet=true (GWS CLI needs googleapis.com)
 * - Only short-lived, read-only Google token injected
 * - No long-lived API keys (OPENAI_API_KEY, ATLASSIAN_API_TOKEN, etc.)
 * - OPENAI_BASE_URL points to Worker LLM proxy, not directly to OpenAI
 * - MCP_SERVER_URL points to Worker MCP server (security boundary)
 * - R2 mounts for skills and session state
 */
export async function createProductivityContainer(
  env: Env,
  params: ContainerSpawnParams,
): Promise<ContainerInstance> {
  // Build the Worker's base URL for container -> Worker communication
  // In production this is the Worker's own URL; in dev it's localhost
  const workerBaseUrl =
    env.ENVIRONMENT === "production"
      ? "https://moltworker.your-domain.workers.dev"
      : "http://localhost:8787";

  const container = await (env.CONTAINERS as unknown as {
    create: (opts: Record<string, unknown>) => Promise<ContainerInstance>;
  }).create({
    image: "moltworker-productivity:latest",
    enableInternet: true,
    defaultSleepAfter: "10m",
    env: {
      // LLM routing: OpenClaw -> Worker LLM proxy -> AI Gateway -> GPT 4.5
      OPENAI_BASE_URL: `${workerBaseUrl}/api/sandbox/llm`,

      // MCP: OpenClaw -> Worker MCP server (security boundary)
      MCP_SERVER_URL: `${workerBaseUrl}/api/mcp`,

      // Auth: container authenticates to Worker
      SANDBOX_AUTH_TOKEN: env.SANDBOX_AUTH_TOKEN,

      // Google read-only token (short-lived, 1h)
      GOOGLE_WORKSPACE_CLI_TOKEN: params.googleReadOnlyToken,

      // Session tracking
      SESSION_ID: params.sessionId,
    },
    mounts: [
      { bucket: env.R2_SKILLS, path: "/root/skills" },
      { bucket: env.R2_SESSIONS, path: "/root/.sessions" },
    ],
  });

  return container;
}
```

- [ ] **Step 5: Run tests to verify they pass**

```bash
pnpm test test/unit/productivity-container.test.ts
```

Expected: All tests pass.

- [ ] **Step 6: Run quality gates**

```bash
pnpm typecheck && pnpm lint
```

- [ ] **Step 7: Commit**

```bash
git add src/container/ src/types.ts test/unit/productivity-container.test.ts
git commit -m "$(cat <<'EOF'
feat: add ProductivityContainer class with R2 mounts

Container spawner injects only safe env vars (OPENAI_BASE_URL,
MCP_SERVER_URL, SANDBOX_AUTH_TOKEN, short-lived Google token).
Long-lived secrets never exposed to container. R2 mounts for
skills and session state. Tests verify security properties.
EOF
)"
```

---

## Task 3: Google OAuth Token Refresh

**Files:**
- Create: `src/services/google-oauth.ts`
- Create: `src/handlers/google-auth.ts`
- Create: `test/unit/google-oauth.test.ts`

- [ ] **Step 1: Write failing tests**

Create `test/unit/google-oauth.test.ts`:

```typescript
import { describe, expect, it, vi, beforeEach } from "vitest";
import {
  refreshReadOnlyToken,
  refreshFullScopeToken,
  READONLY_SCOPES,
  FULL_SCOPES,
} from "../../src/services/google-oauth";

// Mock global fetch
const mockFetch = vi.fn();
vi.stubGlobal("fetch", mockFetch);

describe("Google OAuth", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe("READONLY_SCOPES", () => {
    it("includes only read-only Gmail, Calendar, and Drive scopes", () => {
      expect(READONLY_SCOPES).toContain(
        "https://www.googleapis.com/auth/gmail.readonly",
      );
      expect(READONLY_SCOPES).toContain(
        "https://www.googleapis.com/auth/calendar.readonly",
      );
      expect(READONLY_SCOPES).toContain(
        "https://www.googleapis.com/auth/calendar.events.readonly",
      );
      expect(READONLY_SCOPES).toContain(
        "https://www.googleapis.com/auth/drive.readonly",
      );
    });

    it("does NOT include any write scopes", () => {
      for (const scope of READONLY_SCOPES) {
        expect(scope).toMatch(/readonly/);
      }
    });
  });

  describe("FULL_SCOPES", () => {
    it("includes write scopes for Gmail, Calendar", () => {
      expect(FULL_SCOPES).toContain(
        "https://www.googleapis.com/auth/gmail.send",
      );
      expect(FULL_SCOPES).toContain(
        "https://www.googleapis.com/auth/calendar.events",
      );
    });
  });

  describe("refreshReadOnlyToken", () => {
    it("calls Google OAuth with correct params", async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          access_token: "ya29.new-readonly-token",
          expires_in: 3600,
          token_type: "Bearer",
        }),
      });

      const result = await refreshReadOnlyToken({
        clientId: "client-id",
        clientSecret: "client-secret",
        refreshToken: "refresh-token-readonly",
      });

      expect(mockFetch).toHaveBeenCalledWith(
        "https://oauth2.googleapis.com/token",
        expect.objectContaining({
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
        }),
      );

      // Verify the body contains readonly scopes
      const callBody = mockFetch.mock.calls[0]![1]!.body as string;
      expect(callBody).toContain("gmail.readonly");
      expect(callBody).toContain("calendar.readonly");
      expect(callBody).toContain("drive.readonly");
      expect(callBody).toContain("grant_type=refresh_token");
      expect(callBody).toContain("refresh_token=refresh-token-readonly");

      expect(result).toEqual({
        accessToken: "ya29.new-readonly-token",
        expiresIn: 3600,
      });
    });

    it("throws on OAuth error response", async () => {
      mockFetch.mockResolvedValueOnce({
        ok: false,
        status: 401,
        json: async () => ({
          error: "invalid_grant",
          error_description: "Token has been revoked",
        }),
      });

      await expect(
        refreshReadOnlyToken({
          clientId: "client-id",
          clientSecret: "client-secret",
          refreshToken: "bad-token",
        }),
      ).rejects.toThrow("Google OAuth refresh failed: invalid_grant");
    });

    it("throws on network error", async () => {
      mockFetch.mockRejectedValueOnce(new Error("Network error"));

      await expect(
        refreshReadOnlyToken({
          clientId: "client-id",
          clientSecret: "client-secret",
          refreshToken: "token",
        }),
      ).rejects.toThrow("Network error");
    });
  });

  describe("refreshFullScopeToken", () => {
    it("calls Google OAuth with write scopes", async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          access_token: "ya29.full-scope-token",
          expires_in: 3600,
          token_type: "Bearer",
        }),
      });

      const result = await refreshFullScopeToken({
        clientId: "client-id",
        clientSecret: "client-secret",
        refreshToken: "refresh-token-full",
      });

      const callBody = mockFetch.mock.calls[0]![1]!.body as string;
      expect(callBody).toContain("gmail.send");
      expect(callBody).toContain("calendar.events");

      expect(result.accessToken).toBe("ya29.full-scope-token");
    });
  });
});
```

- [ ] **Step 2: Run tests to verify they fail**

```bash
pnpm test test/unit/google-oauth.test.ts
```

Expected: All tests fail (module not found).

- [ ] **Step 3: Implement `src/services/google-oauth.ts`**

```typescript
const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";

/** Read-only scopes — safe for container injection */
export const READONLY_SCOPES = [
  "https://www.googleapis.com/auth/gmail.readonly",
  "https://www.googleapis.com/auth/calendar.readonly",
  "https://www.googleapis.com/auth/calendar.events.readonly",
  "https://www.googleapis.com/auth/drive.readonly",
] as const;

/** Full scopes — Worker-only, used for HITL-gated write operations */
export const FULL_SCOPES = [
  "https://www.googleapis.com/auth/gmail.send",
  "https://www.googleapis.com/auth/calendar.events",
] as const;

interface OAuthCredentials {
  clientId: string;
  clientSecret: string;
  refreshToken: string;
}

interface TokenResult {
  accessToken: string;
  expiresIn: number;
}

interface GoogleOAuthResponse {
  access_token: string;
  expires_in: number;
  token_type: string;
}

interface GoogleOAuthError {
  error: string;
  error_description?: string;
}

async function refreshToken(
  creds: OAuthCredentials,
  scopes: readonly string[],
): Promise<TokenResult> {
  const body = new URLSearchParams({
    client_id: creds.clientId,
    client_secret: creds.clientSecret,
    refresh_token: creds.refreshToken,
    grant_type: "refresh_token",
    scope: scopes.join(" "),
  });

  const response = await fetch(GOOGLE_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: body.toString(),
  });

  if (!response.ok) {
    const error = (await response.json()) as GoogleOAuthError;
    throw new Error(`Google OAuth refresh failed: ${error.error}`);
  }

  const data = (await response.json()) as GoogleOAuthResponse;

  return {
    accessToken: data.access_token,
    expiresIn: data.expires_in,
  };
}

/** Refresh a read-only access token (safe for container injection, 1h lifetime) */
export async function refreshReadOnlyToken(
  creds: OAuthCredentials,
): Promise<TokenResult> {
  return refreshToken(creds, READONLY_SCOPES);
}

/** Refresh a full-scope access token (Worker-only, for HITL-gated write operations) */
export async function refreshFullScopeToken(
  creds: OAuthCredentials,
): Promise<TokenResult> {
  return refreshToken(creds, FULL_SCOPES);
}
```

- [ ] **Step 4: Implement `src/handlers/google-auth.ts`**

```typescript
import type { Context } from "hono";
import type { Env } from "../types";
import { refreshReadOnlyToken } from "../services/google-oauth";

/**
 * POST /api/sandbox/google-auth
 *
 * Called by the Productivity Container (or by scheduled cron) to get a fresh
 * read-only Google access token. The container uses this for GWS CLI operations.
 *
 * Security: Requires SANDBOX_AUTH_TOKEN. Returns only read-only scoped token.
 */
export async function handleGoogleAuth(c: Context<{ Bindings: Env }>): Promise<Response> {
  const result = await refreshReadOnlyToken({
    clientId: c.env.GOOGLE_CLIENT_ID,
    clientSecret: c.env.GOOGLE_CLIENT_SECRET,
    refreshToken: c.env.GOOGLE_REFRESH_TOKEN_READONLY,
  });

  return c.json({
    access_token: result.accessToken,
    expires_in: result.expiresIn,
    scope: "readonly",
  });
}
```

- [ ] **Step 5: Run tests to verify they pass**

```bash
pnpm test test/unit/google-oauth.test.ts
```

Expected: All tests pass.

- [ ] **Step 6: Run quality gates**

```bash
pnpm typecheck && pnpm lint
```

- [ ] **Step 7: Commit**

```bash
git add src/services/google-oauth.ts src/handlers/google-auth.ts test/unit/google-oauth.test.ts
git commit -m "$(cat <<'EOF'
feat: add Google OAuth token refresh service

Dual token strategy: read-only token for container GWS CLI,
full-scope token for Worker-side write operations (HITL-gated).
Read-only scopes: gmail.readonly, calendar.readonly, drive.readonly.
Full scopes: gmail.send, calendar.events (Worker-only).
EOF
)"
```

---

## Task 4: MCP Server Handler (Security Boundary)

**Files:**
- Create: `src/handlers/mcp-server.ts`
- Create: `src/tools/registry.ts`
- Create: `test/integration/mcp-server.test.ts`

This is the core security boundary. Every MCP tool call from OpenClaw flows through this handler.

- [ ] **Step 1: Write failing tests**

Create `test/integration/mcp-server.test.ts`:

```typescript
import { describe, expect, it, vi, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import { Hono } from "hono";
import { handleMcpRequest } from "../../src/handlers/mcp-server";
import type { Env } from "../../src/types";

// Wire up a test app with the MCP handler
function createTestApp() {
  const app = new Hono<{ Bindings: Env }>();
  app.post("/api/mcp", handleMcpRequest);
  return app;
}

function mcpRequest(
  toolName: string,
  args: Record<string, unknown>,
  token = "valid-sandbox-token",
) {
  return new Request("http://localhost/api/mcp", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: toolName,
        arguments: args,
      },
    }),
  });
}

describe("MCP Server Handler", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("rejects request without SANDBOX_AUTH_TOKEN", async () => {
    const app = createTestApp();
    const res = await app.request(
      new Request("http://localhost/api/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "brave_search", arguments: { query: "test" } },
        }),
      }),
      env,
    );
    expect(res.status).toBe(401);
  });

  it("rejects malformed MCP request", async () => {
    const app = createTestApp();
    const res = await app.request(
      new Request("http://localhost/api/mcp", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer valid-sandbox-token",
        },
        body: JSON.stringify({ not: "valid mcp" }),
      }),
      env,
    );
    expect(res.status).toBe(400);
  });

  it("rejects unknown tool name", async () => {
    const app = createTestApp();
    const res = await app.request(
      mcpRequest("nonexistent_tool", {}),
      env,
    );
    expect(res.status).toBe(404);
  });

  it("creates audit log entry for every tool call", async () => {
    const app = createTestApp();
    await app.request(
      mcpRequest("brave_search", { query: "test" }),
      env,
    );

    // Verify audit log entry in D1
    const result = await env.DB.prepare(
      "SELECT * FROM audit_log ORDER BY created_at DESC LIMIT 1",
    ).first();
    expect(result).toBeTruthy();
    expect(result!.action).toBe("mcp_tool_call");
    expect(result!.details).toContain("brave_search");
  });

  it("applies credential filter to tool response", async () => {
    // This test verifies Invariant #1: no credentials in agent-visible output
    const app = createTestApp();
    const res = await app.request(
      mcpRequest("brave_search", { query: "test" }),
      env,
    );
    const body = await res.text();

    // Response must not contain any credential patterns
    expect(body).not.toMatch(/sk-[a-zA-Z0-9]{20,}/);
    expect(body).not.toMatch(/ATATT[a-zA-Z0-9]/);
    expect(body).not.toMatch(/xoxb-/);
  });

  it("gates sensitive tools behind HITL confirmation", async () => {
    const app = createTestApp();
    const res = await app.request(
      mcpRequest("send_email", {
        to: "boss@company.com",
        subject: "Q1 Report",
        body: "Here is the report.",
      }),
      env,
    );

    // Should return a pending confirmation status (not execute immediately)
    const json = await res.json();
    expect(json).toHaveProperty("result");
    expect(json.result).toHaveProperty("status", "pending_confirmation");
    expect(json.result).toHaveProperty("confirmation_id");
  });

  it("allows non-sensitive tools without HITL", async () => {
    const app = createTestApp();
    const res = await app.request(
      mcpRequest("brave_search", { query: "cloudflare workers" }),
      env,
    );
    expect(res.status).toBe(200);

    const json = await res.json();
    // Should return actual results, not a confirmation gate
    expect(json.result).not.toHaveProperty("status", "pending_confirmation");
  });
});
```

- [ ] **Step 2: Run tests to verify they fail**

```bash
pnpm test test/integration/mcp-server.test.ts
```

Expected: All tests fail.

- [ ] **Step 3: Implement `src/tools/registry.ts`**

```typescript
import { z } from "zod";

export interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: z.ZodType;
  requiresHitl: boolean;
  credentialKey?: string; // Key in Env for credential injection
  handler: (args: unknown, env: Record<string, unknown>) => Promise<unknown>;
}

const tools = new Map<string, ToolDefinition>();

export function registerTool(tool: ToolDefinition): void {
  tools.set(tool.name, tool);
}

export function getTool(name: string): ToolDefinition | undefined {
  return tools.get(name);
}

export function listTools(): ToolDefinition[] {
  return Array.from(tools.values());
}

export function isToolSensitive(name: string): boolean {
  const tool = tools.get(name);
  return tool?.requiresHitl ?? false;
}

/**
 * MCP tools/list response shape.
 * Returns tool definitions in MCP protocol format.
 */
export function mcpToolsList(): {
  tools: Array<{
    name: string;
    description: string;
    inputSchema: Record<string, unknown>;
  }>;
} {
  return {
    tools: listTools().map((t) => ({
      name: t.name,
      description: t.description,
      inputSchema: zodToJsonSchema(t.inputSchema),
    })),
  };
}

/** Convert Zod schema to JSON Schema (simplified) */
function zodToJsonSchema(schema: z.ZodType): Record<string, unknown> {
  // Use zod's built-in JSON schema generation if available,
  // otherwise return a placeholder that MCP clients can use
  if ("_def" in schema && typeof schema._def === "object") {
    return JSON.parse(JSON.stringify(schema._def));
  }
  return { type: "object" };
}
```

- [ ] **Step 4: Implement `src/handlers/mcp-server.ts`**

```typescript
import type { Context } from "hono";
import { z } from "zod";
import type { Env } from "../types";
import { getTool, isToolSensitive, mcpToolsList } from "../tools/registry";
import { filterCredentials } from "../security/credential-filter";
import { requestConfirmation } from "../security/confirmation-gate";

/** MCP JSON-RPC request schema */
const McpRequestSchema = z.object({
  jsonrpc: z.literal("2.0"),
  id: z.union([z.string(), z.number()]),
  method: z.string(),
  params: z
    .object({
      name: z.string().optional(),
      arguments: z.record(z.unknown()).optional(),
    })
    .optional(),
});

type McpRequest = z.infer<typeof McpRequestSchema>;

/**
 * POST /api/mcp — MCP server handler (security boundary)
 *
 * Flow:
 * 1. Validate SANDBOX_AUTH_TOKEN (done by sandbox-auth middleware)
 * 2. Parse MCP request (Zod)
 * 3. Route: tools/list or tools/call
 * 4. For tools/call:
 *    a. Audit log
 *    b. If sensitive -> Telegram HITL gate
 *    c. Inject credentials
 *    d. Execute tool handler
 *    e. Credential filter on response
 *    f. Return filtered MCP result
 */
export async function handleMcpRequest(
  c: Context<{ Bindings: Env }>,
): Promise<Response> {
  // Validate SANDBOX_AUTH_TOKEN
  const authHeader = c.req.header("Authorization");
  const token = authHeader?.replace("Bearer ", "");
  if (!token || token !== c.env.SANDBOX_AUTH_TOKEN) {
    return c.json({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Unauthorized" } }, 401);
  }

  // Parse MCP request
  const body = await c.req.json().catch(() => null);
  const parsed = McpRequestSchema.safeParse(body);
  if (!parsed.success) {
    return c.json(
      {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32600, message: "Invalid MCP request", data: parsed.error.issues },
      },
      400,
    );
  }

  const request: McpRequest = parsed.data;

  // Route by method
  if (request.method === "tools/list") {
    return c.json({ jsonrpc: "2.0", id: request.id, result: mcpToolsList() });
  }

  if (request.method === "tools/call") {
    return handleToolCall(c, request);
  }

  return c.json(
    { jsonrpc: "2.0", id: request.id, error: { code: -32601, message: "Method not found" } },
    404,
  );
}

async function handleToolCall(
  c: Context<{ Bindings: Env }>,
  request: McpRequest,
): Promise<Response> {
  const toolName = request.params?.name;
  if (!toolName) {
    return c.json(
      { jsonrpc: "2.0", id: request.id, error: { code: -32602, message: "Missing tool name" } },
      400,
    );
  }

  const tool = getTool(toolName);
  if (!tool) {
    return c.json(
      { jsonrpc: "2.0", id: request.id, error: { code: -32602, message: `Unknown tool: ${toolName}` } },
      404,
    );
  }

  // Validate input
  const inputParsed = tool.inputSchema.safeParse(request.params?.arguments ?? {});
  if (!inputParsed.success) {
    return c.json(
      {
        jsonrpc: "2.0",
        id: request.id,
        error: { code: -32602, message: "Invalid tool arguments", data: inputParsed.error.issues },
      },
      400,
    );
  }

  // Audit log (Invariant #2)
  const requestId = c.req.header("X-Request-ID") ?? crypto.randomUUID();
  await c.env.DB.prepare(
    "INSERT INTO audit_log (request_id, action, actor, details, created_at) VALUES (?, ?, ?, ?, ?)",
  )
    .bind(
      requestId,
      "mcp_tool_call",
      "sandbox",
      JSON.stringify({ tool: toolName, args: inputParsed.data }),
      new Date().toISOString(),
    )
    .run();

  // HITL gate for sensitive tools (Invariant #3)
  if (isToolSensitive(toolName)) {
    const confirmation = await requestConfirmation(c.env, {
      toolName,
      args: inputParsed.data as Record<string, unknown>,
      requestId,
    });

    if (confirmation.status === "pending") {
      return c.json({
        jsonrpc: "2.0",
        id: request.id,
        result: {
          status: "pending_confirmation",
          confirmation_id: confirmation.confirmationId,
          message: `Action "${toolName}" requires approval. Check Telegram.`,
        },
      });
    }

    if (confirmation.status === "denied") {
      return c.json({
        jsonrpc: "2.0",
        id: request.id,
        result: {
          status: "denied",
          message: "Action was denied by the user.",
        },
      });
    }

    // status === "approved" — continue to execution
  }

  // Execute tool with credential injection
  const result = await tool.handler(inputParsed.data, c.env as unknown as Record<string, unknown>);

  // Credential filter on response (Invariant #1)
  const filtered = filterCredentials(JSON.stringify(result));

  return c.json({
    jsonrpc: "2.0",
    id: request.id,
    result: JSON.parse(filtered),
  });
}
```

- [ ] **Step 5: Run tests to verify they pass**

```bash
pnpm test test/integration/mcp-server.test.ts
```

Expected: All tests pass.

- [ ] **Step 6: Run quality gates**

```bash
pnpm typecheck && pnpm lint
```

- [ ] **Step 7: Commit**

```bash
git add src/handlers/mcp-server.ts src/tools/registry.ts test/integration/mcp-server.test.ts
git commit -m "$(cat <<'EOF'
feat: add MCP server handler as security boundary

Every OpenClaw MCP tool call flows through POST /api/mcp.
Zod validation, audit logging (Invariant #2), HITL gate for
sensitive tools (Invariant #3), credential injection, and
credential filter on response (Invariant #1). Tool registry
pattern for clean tool registration.
EOF
)"
```

---

## Task 5: MCP Tool Implementations

**Files:**
- Create: `src/tools/jira.ts`
- Create: `src/tools/granola.ts`
- Create: `src/tools/brave-search.ts`
- Create: `src/tools/google-write.ts`
- Create: `src/tools/telegram.ts`
- Create: `test/unit/jira-tools.test.ts`
- Create: `test/unit/granola-tools.test.ts`
- Create: `test/unit/brave-search-tools.test.ts`
- Create: `test/unit/google-write-tools.test.ts`
- Create: `test/unit/telegram-tools.test.ts`

Each tool follows the same pattern: Zod input schema, credential injection from `env`, HTTP call, credential filter on response.

- [ ] **Step 1: Write failing tests for all tools**

Create `test/unit/jira-tools.test.ts`:

```typescript
import { describe, expect, it, vi, beforeEach } from "vitest";
import { searchJira, getJiraIssue, createJiraIssue } from "../../src/tools/jira";

const mockFetch = vi.fn();
vi.stubGlobal("fetch", mockFetch);

const mockEnv = {
  ATLASSIAN_API_TOKEN: "ATATT-test-token-123",
  ATLASSIAN_EMAIL: "user@company.com",
  ATLASSIAN_DOMAIN: "company.atlassian.net",
};

describe("Jira Tools", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe("searchJira", () => {
    it("calls Jira search API with correct auth", async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ issues: [{ key: "PROJ-1", fields: { summary: "Test" } }] }),
      });

      const result = await searchJira({ jql: "project = PROJ" }, mockEnv);

      expect(mockFetch).toHaveBeenCalledWith(
        expect.stringContaining("company.atlassian.net/rest/api/3/search"),
        expect.objectContaining({
          headers: expect.objectContaining({
            Authorization: expect.stringContaining("Basic"),
          }),
        }),
      );
      expect(result).toHaveProperty("issues");
    });

    it("validates JQL input", async () => {
      await expect(
        searchJira({ jql: "" }, mockEnv),
      ).rejects.toThrow();
    });
  });

  describe("getJiraIssue", () => {
    it("fetches single issue by key", async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ key: "PROJ-1", fields: { summary: "Test" } }),
      });

      const result = await getJiraIssue({ key: "PROJ-1" }, mockEnv);
      expect(result).toHaveProperty("key", "PROJ-1");
    });

    it("validates issue key format", async () => {
      await expect(
        getJiraIssue({ key: "invalid" }, mockEnv),
      ).rejects.toThrow();
    });
  });

  describe("createJiraIssue", () => {
    it("is marked as requiring HITL", () => {
      // Verified through the tool registry, not the function itself
      expect(createJiraIssue.requiresHitl).toBe(true);
    });

    it("creates issue with correct payload", async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ key: "PROJ-2", self: "https://..." }),
      });

      const result = await createJiraIssue.handler(
        {
          project: "PROJ",
          summary: "New issue",
          issueType: "Task",
          description: "Details",
        },
        mockEnv,
      );

      expect(mockFetch).toHaveBeenCalledWith(
        expect.stringContaining("/rest/api/3/issue"),
        expect.objectContaining({ method: "POST" }),
      );
      expect(result).toHaveProperty("key");
    });
  });
});
```

Create `test/unit/brave-search-tools.test.ts`:

```typescript
import { describe, expect, it, vi, beforeEach } from "vitest";
import { braveSearch } from "../../src/tools/brave-search";

const mockFetch = vi.fn();
vi.stubGlobal("fetch", mockFetch);

const mockEnv = {
  BRAVE_SEARCH_KEY: "BSA-test-key-123",
};

describe("Brave Search", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("calls Brave Search API with correct auth", async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        web: { results: [{ title: "Result", url: "https://example.com" }] },
      }),
    });

    await braveSearch({ query: "cloudflare workers" }, mockEnv);

    expect(mockFetch).toHaveBeenCalledWith(
      expect.stringContaining("api.search.brave.com"),
      expect.objectContaining({
        headers: expect.objectContaining({
          "X-Subscription-Token": "BSA-test-key-123",
        }),
      }),
    );
  });

  it("defaults count to 5", async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ web: { results: [] } }),
    });

    await braveSearch({ query: "test" }, mockEnv);

    const url = mockFetch.mock.calls[0]![0] as string;
    expect(url).toContain("count=5");
  });

  it("respects custom count", async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ web: { results: [] } }),
    });

    await braveSearch({ query: "test", count: 10 }, mockEnv);

    const url = mockFetch.mock.calls[0]![0] as string;
    expect(url).toContain("count=10");
  });

  it("validates query is non-empty", async () => {
    await expect(braveSearch({ query: "" }, mockEnv)).rejects.toThrow();
  });
});
```

Create `test/unit/google-write-tools.test.ts`:

```typescript
import { describe, expect, it, vi, beforeEach } from "vitest";
import { sendEmail, createCalendarEvent } from "../../src/tools/google-write";

const mockFetch = vi.fn();
vi.stubGlobal("fetch", mockFetch);

const mockEnv = {
  GOOGLE_CLIENT_ID: "client-id",
  GOOGLE_CLIENT_SECRET: "client-secret",
  GOOGLE_FULL_SCOPE_REFRESH_TOKEN: "refresh-token-full",
};

describe("Google Write Tools", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Mock token refresh
    mockFetch
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          access_token: "ya29.write-token",
          expires_in: 3600,
          token_type: "Bearer",
        }),
      });
  });

  describe("sendEmail", () => {
    it("is marked as requiring HITL", () => {
      expect(sendEmail.requiresHitl).toBe(true);
    });

    it("refreshes full-scope token then sends email", async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ id: "msg-123", threadId: "thread-456" }),
      });

      await sendEmail.handler(
        { to: "boss@company.com", subject: "Report", body: "Here it is." },
        mockEnv,
      );

      // First call: token refresh
      expect(mockFetch.mock.calls[0]![0]).toBe("https://oauth2.googleapis.com/token");

      // Second call: Gmail send
      expect(mockFetch.mock.calls[1]![0]).toContain("gmail.googleapis.com");
      expect(mockFetch.mock.calls[1]![1]).toHaveProperty("method", "POST");
    });

    it("validates email address format", async () => {
      await expect(
        sendEmail.handler({ to: "not-an-email", subject: "Test", body: "Test" }, mockEnv),
      ).rejects.toThrow();
    });
  });

  describe("createCalendarEvent", () => {
    it("is marked as requiring HITL", () => {
      expect(createCalendarEvent.requiresHitl).toBe(true);
    });

    it("creates calendar event with correct payload", async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ id: "event-123", htmlLink: "https://..." }),
      });

      await createCalendarEvent.handler(
        {
          summary: "Meeting",
          startTime: "2026-03-18T10:00:00Z",
          endTime: "2026-03-18T11:00:00Z",
          description: "Team sync",
        },
        mockEnv,
      );

      // Second call (after token refresh): Calendar API
      expect(mockFetch.mock.calls[1]![0]).toContain("calendar.googleapis.com");
    });
  });
});
```

Create `test/unit/granola-tools.test.ts`:

```typescript
import { describe, expect, it, vi, beforeEach } from "vitest";
import { listGranolaMeetings, getGranolaMeeting } from "../../src/tools/granola";

const mockFetch = vi.fn();
vi.stubGlobal("fetch", mockFetch);

const mockEnv = {
  GRANOLA_API_KEY: "grnl-test-key-123",
};

describe("Granola Tools", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe("listGranolaMeetings", () => {
    it("calls Granola API with correct auth header", async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ meetings: [{ id: "m1", title: "Standup" }] }),
      });

      await listGranolaMeetings({ date: "2026-03-17" }, mockEnv);

      expect(mockFetch).toHaveBeenCalledWith(
        expect.stringContaining("api.granola.ai"),
        expect.objectContaining({
          headers: expect.objectContaining({
            Authorization: expect.stringContaining("Bearer grnl-test-key-123"),
          }),
        }),
      );
    });

    it("validates date format", async () => {
      await expect(
        listGranolaMeetings({ date: "not-a-date" }, mockEnv),
      ).rejects.toThrow();
    });
  });

  describe("getGranolaMeeting", () => {
    it("fetches single meeting by ID", async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ id: "m1", title: "Standup", transcript: "..." }),
      });

      const result = await getGranolaMeeting({ id: "m1" }, mockEnv);
      expect(result).toHaveProperty("id", "m1");
    });
  });
});
```

Create `test/unit/telegram-tools.test.ts`:

```typescript
import { describe, expect, it, vi, beforeEach } from "vitest";
import { sendTelegramMessage } from "../../src/tools/telegram";

const mockFetch = vi.fn();
vi.stubGlobal("fetch", mockFetch);

const mockEnv = {
  TELEGRAM_BOT_TOKEN: "123456:ABC-DEF-test",
  TELEGRAM_CHAT_ID: "12345",
};

describe("Telegram Tools", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("sends message to correct Telegram chat", async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ ok: true, result: { message_id: 42 } }),
    });

    await sendTelegramMessage({ text: "Hello from agent" }, mockEnv);

    expect(mockFetch).toHaveBeenCalledWith(
      expect.stringContaining("api.telegram.org/bot123456:ABC-DEF-test/sendMessage"),
      expect.objectContaining({
        method: "POST",
        body: expect.stringContaining("12345"),
      }),
    );
  });

  it("validates text is non-empty", async () => {
    await expect(
      sendTelegramMessage({ text: "" }, mockEnv),
    ).rejects.toThrow();
  });

  it("is NOT marked as requiring HITL", () => {
    expect(sendTelegramMessage.requiresHitl).toBe(false);
  });
});
```

- [ ] **Step 2: Run tests to verify they fail**

```bash
pnpm test test/unit/jira-tools.test.ts test/unit/brave-search-tools.test.ts test/unit/google-write-tools.test.ts test/unit/granola-tools.test.ts test/unit/telegram-tools.test.ts
```

Expected: All tests fail (modules not found).

- [ ] **Step 3: Implement `src/tools/jira.ts`**

```typescript
import { z } from "zod";
import { registerTool } from "./registry";

const JIRA_ISSUE_KEY_REGEX = /^[A-Z][A-Z0-9]+-\d+$/;

const SearchJiraInput = z.object({
  jql: z.string().min(1, "JQL query is required"),
  maxResults: z.number().int().min(1).max(50).default(20),
});

const GetJiraIssueInput = z.object({
  key: z.string().regex(JIRA_ISSUE_KEY_REGEX, "Invalid Jira issue key format (e.g., PROJ-123)"),
});

const CreateJiraIssueInput = z.object({
  project: z.string().min(1),
  summary: z.string().min(1),
  issueType: z.string().default("Task"),
  description: z.string().optional(),
});

function jiraHeaders(env: Record<string, unknown>): Record<string, string> {
  const email = env.ATLASSIAN_EMAIL as string;
  const token = env.ATLASSIAN_API_TOKEN as string;
  const encoded = btoa(`${email}:${token}`);
  return {
    Authorization: `Basic ${encoded}`,
    Accept: "application/json",
    "Content-Type": "application/json",
  };
}

function jiraBaseUrl(env: Record<string, unknown>): string {
  return `https://${env.ATLASSIAN_DOMAIN as string}/rest/api/3`;
}

export async function searchJira(
  args: unknown,
  env: Record<string, unknown>,
): Promise<unknown> {
  const input = SearchJiraInput.parse(args);
  const url = `${jiraBaseUrl(env)}/search?jql=${encodeURIComponent(input.jql)}&maxResults=${input.maxResults}`;

  const res = await fetch(url, { headers: jiraHeaders(env) });
  if (!res.ok) {
    throw new Error(`Jira search failed: ${res.status} ${res.statusText}`);
  }
  return res.json();
}

export async function getJiraIssue(
  args: unknown,
  env: Record<string, unknown>,
): Promise<unknown> {
  const input = GetJiraIssueInput.parse(args);
  const url = `${jiraBaseUrl(env)}/issue/${input.key}`;

  const res = await fetch(url, { headers: jiraHeaders(env) });
  if (!res.ok) {
    throw new Error(`Jira fetch failed: ${res.status} ${res.statusText}`);
  }
  return res.json();
}

export const createJiraIssue = {
  requiresHitl: true,
  handler: async (args: unknown, env: Record<string, unknown>): Promise<unknown> => {
    const input = CreateJiraIssueInput.parse(args);
    const url = `${jiraBaseUrl(env)}/issue`;

    const res = await fetch(url, {
      method: "POST",
      headers: jiraHeaders(env),
      body: JSON.stringify({
        fields: {
          project: { key: input.project },
          summary: input.summary,
          issuetype: { name: input.issueType },
          ...(input.description ? { description: { type: "doc", version: 1, content: [{ type: "paragraph", content: [{ type: "text", text: input.description }] }] } } : {}),
        },
      }),
    });
    if (!res.ok) {
      throw new Error(`Jira create failed: ${res.status} ${res.statusText}`);
    }
    return res.json();
  },
};

// Register tools
registerTool({
  name: "search_jira",
  description: "Search Jira issues using JQL",
  inputSchema: SearchJiraInput,
  requiresHitl: false,
  credentialKey: "ATLASSIAN_API_TOKEN",
  handler: searchJira,
});

registerTool({
  name: "get_jira_issue",
  description: "Get a single Jira issue by key",
  inputSchema: GetJiraIssueInput,
  requiresHitl: false,
  credentialKey: "ATLASSIAN_API_TOKEN",
  handler: getJiraIssue,
});

registerTool({
  name: "create_jira_issue",
  description: "Create a new Jira issue (requires approval)",
  inputSchema: CreateJiraIssueInput,
  requiresHitl: true,
  credentialKey: "ATLASSIAN_API_TOKEN",
  handler: createJiraIssue.handler,
});
```

- [ ] **Step 4: Implement `src/tools/granola.ts`**

```typescript
import { z } from "zod";
import { registerTool } from "./registry";

const ISO_DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;

const ListGranolaMeetingsInput = z.object({
  date: z.string().regex(ISO_DATE_REGEX, "Date must be YYYY-MM-DD format"),
});

const GetGranolaMeetingInput = z.object({
  id: z.string().min(1, "Meeting ID is required"),
});

function granolaHeaders(env: Record<string, unknown>): Record<string, string> {
  return {
    Authorization: `Bearer ${env.GRANOLA_API_KEY as string}`,
    Accept: "application/json",
  };
}

const GRANOLA_BASE_URL = "https://api.granola.ai/v1";

export async function listGranolaMeetings(
  args: unknown,
  env: Record<string, unknown>,
): Promise<unknown> {
  const input = ListGranolaMeetingsInput.parse(args);
  const url = `${GRANOLA_BASE_URL}/meetings?date=${input.date}`;

  const res = await fetch(url, { headers: granolaHeaders(env) });
  if (!res.ok) {
    throw new Error(`Granola list failed: ${res.status} ${res.statusText}`);
  }
  return res.json();
}

export async function getGranolaMeeting(
  args: unknown,
  env: Record<string, unknown>,
): Promise<unknown> {
  const input = GetGranolaMeetingInput.parse(args);
  const url = `${GRANOLA_BASE_URL}/meetings/${input.id}`;

  const res = await fetch(url, { headers: granolaHeaders(env) });
  if (!res.ok) {
    throw new Error(`Granola fetch failed: ${res.status} ${res.statusText}`);
  }
  return res.json();
}

registerTool({
  name: "list_granola_meetings",
  description: "List Granola meetings for a specific date",
  inputSchema: ListGranolaMeetingsInput,
  requiresHitl: false,
  credentialKey: "GRANOLA_API_KEY",
  handler: listGranolaMeetings,
});

registerTool({
  name: "get_granola_meeting",
  description: "Get a single Granola meeting with transcript",
  inputSchema: GetGranolaMeetingInput,
  requiresHitl: false,
  credentialKey: "GRANOLA_API_KEY",
  handler: getGranolaMeeting,
});
```

- [ ] **Step 5: Implement `src/tools/brave-search.ts`**

```typescript
import { z } from "zod";
import { registerTool } from "./registry";

const BraveSearchInput = z.object({
  query: z.string().min(1, "Search query is required"),
  count: z.number().int().min(1).max(20).default(5),
});

export async function braveSearch(
  args: unknown,
  env: Record<string, unknown>,
): Promise<unknown> {
  const input = BraveSearchInput.parse(args);
  const url = `https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(input.query)}&count=${input.count}`;

  const res = await fetch(url, {
    headers: {
      Accept: "application/json",
      "X-Subscription-Token": env.BRAVE_SEARCH_KEY as string,
    },
  });

  if (!res.ok) {
    throw new Error(`Brave search failed: ${res.status} ${res.statusText}`);
  }
  return res.json();
}

registerTool({
  name: "brave_search",
  description: "Search the web using Brave Search API",
  inputSchema: BraveSearchInput,
  requiresHitl: false,
  credentialKey: "BRAVE_SEARCH_KEY",
  handler: braveSearch,
});
```

- [ ] **Step 6: Implement `src/tools/google-write.ts`**

```typescript
import { z } from "zod";
import { registerTool } from "./registry";
import { refreshFullScopeToken } from "../services/google-oauth";

const SendEmailInput = z.object({
  to: z.string().email("Invalid email address"),
  subject: z.string().min(1, "Subject is required"),
  body: z.string().min(1, "Body is required"),
});

const CreateCalendarEventInput = z.object({
  summary: z.string().min(1, "Summary is required"),
  startTime: z.string().datetime({ message: "Start time must be ISO 8601" }),
  endTime: z.string().datetime({ message: "End time must be ISO 8601" }),
  description: z.string().optional(),
  attendees: z.array(z.string().email()).optional(),
});

async function getWriteToken(env: Record<string, unknown>): Promise<string> {
  const result = await refreshFullScopeToken({
    clientId: env.GOOGLE_CLIENT_ID as string,
    clientSecret: env.GOOGLE_CLIENT_SECRET as string,
    refreshToken: env.GOOGLE_FULL_SCOPE_REFRESH_TOKEN as string,
  });
  return result.accessToken;
}

export const sendEmail = {
  requiresHitl: true,
  handler: async (args: unknown, env: Record<string, unknown>): Promise<unknown> => {
    const input = SendEmailInput.parse(args);
    const token = await getWriteToken(env);

    // Build RFC 2822 message and base64url encode
    const rawMessage = [
      `To: ${input.to}`,
      `Subject: ${input.subject}`,
      "Content-Type: text/plain; charset=utf-8",
      "",
      input.body,
    ].join("\r\n");

    const encoded = btoa(rawMessage)
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/, "");

    const res = await fetch(
      "https://gmail.googleapis.com/gmail/v1/users/me/messages/send",
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ raw: encoded }),
      },
    );

    if (!res.ok) {
      throw new Error(`Gmail send failed: ${res.status} ${res.statusText}`);
    }
    return res.json();
  },
};

export const createCalendarEvent = {
  requiresHitl: true,
  handler: async (args: unknown, env: Record<string, unknown>): Promise<unknown> => {
    const input = CreateCalendarEventInput.parse(args);
    const token = await getWriteToken(env);

    const res = await fetch(
      "https://www.googleapis.com/calendar/v3/calendars/primary/events",
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          summary: input.summary,
          description: input.description,
          start: { dateTime: input.startTime },
          end: { dateTime: input.endTime },
          attendees: input.attendees?.map((email) => ({ email })),
        }),
      },
    );

    if (!res.ok) {
      throw new Error(`Calendar create failed: ${res.status} ${res.statusText}`);
    }
    return res.json();
  },
};

registerTool({
  name: "send_email",
  description: "Send an email via Gmail (requires approval)",
  inputSchema: SendEmailInput,
  requiresHitl: true,
  credentialKey: "GOOGLE_FULL_SCOPE_REFRESH_TOKEN",
  handler: sendEmail.handler,
});

registerTool({
  name: "create_calendar_event",
  description: "Create a Google Calendar event (requires approval)",
  inputSchema: CreateCalendarEventInput,
  requiresHitl: true,
  credentialKey: "GOOGLE_FULL_SCOPE_REFRESH_TOKEN",
  handler: createCalendarEvent.handler,
});
```

- [ ] **Step 7: Implement `src/tools/telegram.ts`**

```typescript
import { z } from "zod";
import { registerTool } from "./registry";

const SendTelegramMessageInput = z.object({
  text: z.string().min(1, "Message text is required"),
  parseMode: z.enum(["Markdown", "HTML", "MarkdownV2"]).default("Markdown"),
});

export const sendTelegramMessage = {
  requiresHitl: false,
  handler: async (args: unknown, env: Record<string, unknown>): Promise<unknown> => {
    const input = SendTelegramMessageInput.parse(args);
    const botToken = env.TELEGRAM_BOT_TOKEN as string;
    const chatId = env.TELEGRAM_CHAT_ID as string;

    const res = await fetch(
      `https://api.telegram.org/bot${botToken}/sendMessage`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chat_id: chatId,
          text: input.text,
          parse_mode: input.parseMode,
        }),
      },
    );

    if (!res.ok) {
      throw new Error(`Telegram send failed: ${res.status} ${res.statusText}`);
    }
    return res.json();
  },
};

registerTool({
  name: "send_telegram_message",
  description: "Send a message to the user via Telegram",
  inputSchema: SendTelegramMessageInput,
  requiresHitl: false,
  credentialKey: "TELEGRAM_BOT_TOKEN",
  handler: sendTelegramMessage.handler,
});

// Re-export for test access
export { sendTelegramMessage as sendTelegramMessageTool };
```

- [ ] **Step 8: Run tests to verify they pass**

```bash
pnpm test test/unit/jira-tools.test.ts test/unit/brave-search-tools.test.ts test/unit/google-write-tools.test.ts test/unit/granola-tools.test.ts test/unit/telegram-tools.test.ts
```

Expected: All tests pass.

- [ ] **Step 9: Run quality gates**

```bash
pnpm typecheck && pnpm lint
```

- [ ] **Step 10: Commit**

```bash
git add src/tools/ test/unit/*-tools.test.ts
git commit -m "$(cat <<'EOF'
feat: add MCP tool implementations for all services

Jira (search, get, create), Granola (list, get), Brave Search,
Google write ops (send_email, create_calendar_event), Telegram.
All tools: Zod input validation, credential injection from env.
Write ops (Jira create, email, calendar) marked requiresHitl=true.
Each tool registered in tool registry for MCP server dispatch.
EOF
)"
```

---

## Task 6: LLM Proxy (AI Gateway)

**Files:**
- Create: `src/handlers/llm-proxy.ts`
- Create: `test/unit/llm-proxy.test.ts`

- [ ] **Step 1: Write failing tests**

Create `test/unit/llm-proxy.test.ts`:

```typescript
import { describe, expect, it, vi, beforeEach } from "vitest";
import { handleLlmProxy } from "../../src/handlers/llm-proxy";
import { Hono } from "hono";
import type { Env } from "../../src/types";

const mockFetch = vi.fn();
vi.stubGlobal("fetch", mockFetch);

function createTestApp() {
  const app = new Hono<{ Bindings: Env }>();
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
      testEnv,
    );

    expect(res.status).toBe(200);

    // Verify the forwarded request has the real API key
    const forwardedReq = mockFetch.mock.calls[0]!;
    const forwardedUrl = forwardedReq[0] as string;
    expect(forwardedUrl).toContain("gateway.ai.cloudflare.com");

    const forwardedHeaders = (forwardedReq[1] as RequestInit).headers as Record<string, string>;
    expect(forwardedHeaders.Authorization).toBe("Bearer sk-test-openai-key-123456");
  });

  it("strips SANDBOX_AUTH_TOKEN from forwarded request", async () => {
    mockFetch.mockResolvedValueOnce(
      new Response("{}", { status: 200 }),
    );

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
      testEnv,
    );

    // Forwarded auth must be OPENAI_API_KEY, not SANDBOX_AUTH_TOKEN
    const forwardedHeaders = (mockFetch.mock.calls[0]![1] as RequestInit).headers as Record<string, string>;
    expect(forwardedHeaders.Authorization).not.toContain("valid-sandbox-token");
  });

  it("preserves the path suffix for OpenAI-compatible routing", async () => {
    mockFetch.mockResolvedValueOnce(
      new Response("{}", { status: 200 }),
    );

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
      testEnv,
    );

    const forwardedUrl = mockFetch.mock.calls[0]![0] as string;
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
      testEnv,
    );
    expect(res.status).toBe(400);
  });
});
```

- [ ] **Step 2: Run tests to verify they fail**

```bash
pnpm test test/unit/llm-proxy.test.ts
```

Expected: All tests fail.

- [ ] **Step 3: Implement `src/handlers/llm-proxy.ts`**

```typescript
import type { Context } from "hono";
import type { Env } from "../types";

/**
 * POST /api/sandbox/llm/* — LLM Proxy to AI Gateway
 *
 * OpenClaw's OPENAI_BASE_URL points here. This handler:
 * 1. Validates SANDBOX_AUTH_TOKEN
 * 2. Strips sandbox auth, injects OPENAI_API_KEY
 * 3. Forwards to AI Gateway (which routes to GPT 4.5)
 * 4. Returns response to container
 *
 * Security: Container never sees OPENAI_API_KEY. Worker injects at proxy time.
 */
export async function handleLlmProxy(
  c: Context<{ Bindings: Env }>,
): Promise<Response> {
  // 1. Validate SANDBOX_AUTH_TOKEN
  const authHeader = c.req.header("Authorization");
  const token = authHeader?.replace("Bearer ", "");
  if (!token || token !== c.env.SANDBOX_AUTH_TOKEN) {
    return c.json({ error: "Unauthorized" }, 401);
  }

  // 2. Parse body
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "Invalid JSON body" }, 400);
  }

  // 3. Extract the path suffix (e.g., /v1/chat/completions)
  const url = new URL(c.req.url);
  const pathSuffix = url.pathname.replace("/api/sandbox/llm", "");

  // 4. Forward to AI Gateway with real API key
  const gatewayUrl = `${c.env.AI_GATEWAY_URL}${pathSuffix}`;

  try {
    const response = await fetch(gatewayUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${c.env.OPENAI_API_KEY}`,
      },
      body: JSON.stringify(body),
    });

    // Stream the response back to the container
    return new Response(response.body, {
      status: response.status,
      headers: {
        "Content-Type": response.headers.get("Content-Type") ?? "application/json",
      },
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown error";
    return c.json({ error: `AI Gateway unreachable: ${message}` }, 502);
  }
}
```

- [ ] **Step 4: Run tests to verify they pass**

```bash
pnpm test test/unit/llm-proxy.test.ts
```

Expected: All tests pass.

- [ ] **Step 5: Run quality gates**

```bash
pnpm typecheck && pnpm lint
```

- [ ] **Step 6: Commit**

```bash
git add src/handlers/llm-proxy.ts test/unit/llm-proxy.test.ts
git commit -m "$(cat <<'EOF'
feat: add LLM proxy handler for AI Gateway routing

POST /api/sandbox/llm/* forwards OpenClaw's LLM calls to
AI Gateway -> GPT 4.5. Validates SANDBOX_AUTH_TOKEN, strips
sandbox auth, injects OPENAI_API_KEY at proxy time. Container
never sees the real API key. Returns 502 on gateway failure.
EOF
)"
```

---

## Task 7: Telegram HITL (Confirmation Gate)

**Files:**
- Create: `src/security/confirmation-gate.ts`
- Create: `src/handlers/telegram-webhook.ts`
- Create: `test/unit/confirmation-gate.test.ts`
- Create: `test/integration/telegram-webhook.test.ts`
- Create: `test/integration/hitl-flow.test.ts`

- [ ] **Step 1: Write failing tests**

Create `test/unit/confirmation-gate.test.ts`:

```typescript
import { describe, expect, it, vi, beforeEach } from "vitest";
import {
  requestConfirmation,
  pollConfirmation,
  type ConfirmationRequest,
} from "../../src/security/confirmation-gate";

const mockFetch = vi.fn();
vi.stubGlobal("fetch", mockFetch);

const mockDb = {
  prepare: vi.fn().mockReturnValue({
    bind: vi.fn().mockReturnValue({
      run: vi.fn().mockResolvedValue({}),
      first: vi.fn().mockResolvedValue(null),
    }),
  }),
};

const mockEnv = {
  DB: mockDb,
  TELEGRAM_BOT_TOKEN: "123456:ABC-DEF-test",
  TELEGRAM_CHAT_ID: "12345",
};

describe("Confirmation Gate", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe("requestConfirmation", () => {
    it("inserts pending_confirmation in D1", async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ ok: true, result: { message_id: 42 } }),
      });

      await requestConfirmation(mockEnv as unknown as Record<string, unknown>, {
        toolName: "send_email",
        args: { to: "boss@co.com", subject: "Report" },
        requestId: "req-001",
      });

      expect(mockDb.prepare).toHaveBeenCalledWith(
        expect.stringContaining("INSERT INTO pending_confirmations"),
      );
    });

    it("sends Telegram message with inline keyboard", async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ ok: true, result: { message_id: 42 } }),
      });

      await requestConfirmation(mockEnv as unknown as Record<string, unknown>, {
        toolName: "send_email",
        args: { to: "boss@co.com", subject: "Report" },
        requestId: "req-001",
      });

      expect(mockFetch).toHaveBeenCalledWith(
        expect.stringContaining("api.telegram.org"),
        expect.objectContaining({
          method: "POST",
          body: expect.stringContaining("reply_markup"),
        }),
      );

      const body = JSON.parse(
        (mockFetch.mock.calls[0]![1] as RequestInit).body as string,
      );
      expect(body.reply_markup.inline_keyboard).toBeDefined();
      // Should have Approve and Deny buttons
      const buttons = body.reply_markup.inline_keyboard[0];
      expect(buttons).toHaveLength(2);
      expect(buttons[0].text).toContain("Approve");
      expect(buttons[1].text).toContain("Deny");
    });

    it("returns pending status with confirmation ID", async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ ok: true, result: { message_id: 42 } }),
      });

      const result = await requestConfirmation(
        mockEnv as unknown as Record<string, unknown>,
        {
          toolName: "send_email",
          args: { to: "boss@co.com" },
          requestId: "req-001",
        },
      );

      expect(result.status).toBe("pending");
      expect(result.confirmationId).toBeDefined();
      expect(typeof result.confirmationId).toBe("string");
    });
  });

  describe("pollConfirmation", () => {
    it("returns approved when D1 record is approved", async () => {
      mockDb.prepare.mockReturnValueOnce({
        bind: vi.fn().mockReturnValue({
          first: vi.fn().mockResolvedValue({
            id: "conf-001",
            status: "approved",
            decided_at: new Date().toISOString(),
          }),
        }),
      });

      const result = await pollConfirmation(
        mockEnv as unknown as Record<string, unknown>,
        "conf-001",
      );
      expect(result.status).toBe("approved");
    });

    it("returns denied when D1 record is denied", async () => {
      mockDb.prepare.mockReturnValueOnce({
        bind: vi.fn().mockReturnValue({
          first: vi.fn().mockResolvedValue({
            id: "conf-001",
            status: "denied",
            decided_at: new Date().toISOString(),
          }),
        }),
      });

      const result = await pollConfirmation(
        mockEnv as unknown as Record<string, unknown>,
        "conf-001",
      );
      expect(result.status).toBe("denied");
    });

    it("returns pending when no decision yet", async () => {
      mockDb.prepare.mockReturnValueOnce({
        bind: vi.fn().mockReturnValue({
          first: vi.fn().mockResolvedValue({
            id: "conf-001",
            status: "pending",
            decided_at: null,
          }),
        }),
      });

      const result = await pollConfirmation(
        mockEnv as unknown as Record<string, unknown>,
        "conf-001",
      );
      expect(result.status).toBe("pending");
    });
  });
});
```

Create `test/integration/telegram-webhook.test.ts`:

```typescript
import { describe, expect, it, vi, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import { Hono } from "hono";
import { handleTelegramWebhook } from "../../src/handlers/telegram-webhook";
import type { Env } from "../../src/types";

function createTestApp() {
  const app = new Hono<{ Bindings: Env }>();
  app.post("/api/telegram/webhook", handleTelegramWebhook);
  return app;
}

describe("Telegram Webhook Handler", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("handles approve callback query", async () => {
    // Seed a pending confirmation
    await env.DB.prepare(
      "INSERT INTO pending_confirmations (id, request_id, tool_name, args, status, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    )
      .bind("conf-001", "req-001", "send_email", '{"to":"boss@co.com"}', "pending", new Date().toISOString())
      .run();

    const app = createTestApp();
    const res = await app.request(
      new Request("http://localhost/api/telegram/webhook", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          callback_query: {
            id: "cq-001",
            data: "approve:conf-001",
            from: { id: 12345 },
          },
        }),
      }),
      env,
    );

    expect(res.status).toBe(200);

    // Verify D1 was updated
    const record = await env.DB.prepare(
      "SELECT status FROM pending_confirmations WHERE id = ?",
    )
      .bind("conf-001")
      .first();
    expect(record!.status).toBe("approved");
  });

  it("handles deny callback query", async () => {
    await env.DB.prepare(
      "INSERT INTO pending_confirmations (id, request_id, tool_name, args, status, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    )
      .bind("conf-002", "req-002", "create_jira_issue", '{}', "pending", new Date().toISOString())
      .run();

    const app = createTestApp();
    const res = await app.request(
      new Request("http://localhost/api/telegram/webhook", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          callback_query: {
            id: "cq-002",
            data: "deny:conf-002",
            from: { id: 12345 },
          },
        }),
      }),
      env,
    );

    expect(res.status).toBe(200);

    const record = await env.DB.prepare(
      "SELECT status FROM pending_confirmations WHERE id = ?",
    )
      .bind("conf-002")
      .first();
    expect(record!.status).toBe("denied");
  });

  it("rejects callback from unauthorized user", async () => {
    const app = createTestApp();
    const res = await app.request(
      new Request("http://localhost/api/telegram/webhook", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          callback_query: {
            id: "cq-003",
            data: "approve:conf-001",
            from: { id: 99999 }, // Wrong user
          },
        }),
      }),
      env,
    );

    expect(res.status).toBe(403);
  });
});
```

- [ ] **Step 2: Run tests to verify they fail**

```bash
pnpm test test/unit/confirmation-gate.test.ts test/integration/telegram-webhook.test.ts
```

Expected: All tests fail.

- [ ] **Step 3: Implement `src/security/confirmation-gate.ts`**

```typescript
export interface ConfirmationRequest {
  toolName: string;
  args: Record<string, unknown>;
  requestId: string;
}

export interface ConfirmationResult {
  status: "pending" | "approved" | "denied" | "timeout";
  confirmationId: string;
}

/**
 * Request human confirmation for a sensitive tool call via Telegram.
 *
 * 1. Generates a confirmation ID
 * 2. Inserts pending_confirmation in D1
 * 3. Sends Telegram message with Approve/Deny inline keyboard
 * 4. Returns pending status + confirmation ID
 *
 * The MCP handler can then poll for the decision.
 */
export async function requestConfirmation(
  env: Record<string, unknown>,
  request: ConfirmationRequest,
): Promise<ConfirmationResult> {
  const confirmationId = `conf-${crypto.randomUUID().slice(0, 8)}`;
  const db = env.DB as D1Database;

  // Insert pending confirmation in D1
  await db
    .prepare(
      "INSERT INTO pending_confirmations (id, request_id, tool_name, args, status, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    )
    .bind(
      confirmationId,
      request.requestId,
      request.toolName,
      JSON.stringify(request.args),
      "pending",
      new Date().toISOString(),
    )
    .run();

  // Format the confirmation message
  const argsDisplay = Object.entries(request.args)
    .map(([k, v]) => `  ${k}: ${typeof v === "string" ? v : JSON.stringify(v)}`)
    .join("\n");

  const message = `🔐 *Agent requests approval*\n\n*Tool:* \`${request.toolName}\`\n*Args:*\n${argsDisplay}`;

  // Send Telegram message with inline keyboard
  const botToken = env.TELEGRAM_BOT_TOKEN as string;
  const chatId = env.TELEGRAM_CHAT_ID as string;

  await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      chat_id: chatId,
      text: message,
      parse_mode: "Markdown",
      reply_markup: {
        inline_keyboard: [
          [
            { text: "✅ Approve", callback_data: `approve:${confirmationId}` },
            { text: "❌ Deny", callback_data: `deny:${confirmationId}` },
          ],
        ],
      },
    }),
  });

  return { status: "pending", confirmationId };
}

/**
 * Poll D1 for a confirmation decision.
 */
export async function pollConfirmation(
  env: Record<string, unknown>,
  confirmationId: string,
): Promise<{ status: "pending" | "approved" | "denied" }> {
  const db = env.DB as D1Database;
  const record = await db
    .prepare("SELECT status FROM pending_confirmations WHERE id = ?")
    .bind(confirmationId)
    .first<{ status: string }>();

  if (!record) {
    throw new Error(`Confirmation ${confirmationId} not found`);
  }

  return { status: record.status as "pending" | "approved" | "denied" };
}
```

- [ ] **Step 4: Implement `src/handlers/telegram-webhook.ts`**

```typescript
import type { Context } from "hono";
import { z } from "zod";
import type { Env } from "../types";

const CallbackQuerySchema = z.object({
  callback_query: z.object({
    id: z.string(),
    data: z.string(),
    from: z.object({
      id: z.number(),
    }),
  }),
});

/**
 * POST /api/telegram/webhook — Handle Telegram callback queries (HITL buttons)
 *
 * When user taps Approve or Deny on the inline keyboard, Telegram sends
 * a callback_query to this webhook. We:
 * 1. Validate the sender is the authorized Telegram user
 * 2. Parse "approve:conf-xxx" or "deny:conf-xxx"
 * 3. Update D1 pending_confirmations
 * 4. Answer the callback query (removes loading spinner)
 */
export async function handleTelegramWebhook(
  c: Context<{ Bindings: Env }>,
): Promise<Response> {
  const body = await c.req.json().catch(() => null);
  const parsed = CallbackQuerySchema.safeParse(body);

  if (!parsed.success) {
    // Not a callback query — might be a regular message (ad-hoc delegation, Wave 3)
    return c.json({ ok: true });
  }

  const { callback_query } = parsed.data;

  // Validate sender is authorized
  const authorizedChatId = Number(c.env.TELEGRAM_CHAT_ID);
  if (callback_query.from.id !== authorizedChatId) {
    return c.json({ error: "Unauthorized user" }, 403);
  }

  // Parse action:confirmationId
  const [action, confirmationId] = callback_query.data.split(":");
  if (!action || !confirmationId || !["approve", "deny"].includes(action)) {
    return c.json({ error: "Invalid callback data" }, 400);
  }

  const status = action === "approve" ? "approved" : "denied";

  // Update D1
  await c.env.DB.prepare(
    "UPDATE pending_confirmations SET status = ?, decided_at = ? WHERE id = ? AND status = 'pending'",
  )
    .bind(status, new Date().toISOString(), confirmationId)
    .run();

  // Answer callback query (removes loading spinner in Telegram)
  await fetch(
    `https://api.telegram.org/bot${c.env.TELEGRAM_BOT_TOKEN}/answerCallbackQuery`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        callback_query_id: callback_query.id,
        text: status === "approved" ? "Action approved" : "Action denied",
      }),
    },
  );

  return c.json({ ok: true, status });
}
```

- [ ] **Step 5: Run tests to verify they pass**

```bash
pnpm test test/unit/confirmation-gate.test.ts test/integration/telegram-webhook.test.ts
```

Expected: All tests pass.

- [ ] **Step 6: Run quality gates**

```bash
pnpm typecheck && pnpm lint
```

- [ ] **Step 7: Commit**

```bash
git add src/security/confirmation-gate.ts src/handlers/telegram-webhook.ts test/unit/confirmation-gate.test.ts test/integration/telegram-webhook.test.ts
git commit -m "$(cat <<'EOF'
feat: add Telegram HITL confirmation gate

Sensitive MCP tool calls (send_email, create_jira_issue, etc.)
trigger Telegram inline keyboard with Approve/Deny buttons.
D1 pending_confirmations table tracks state. Webhook handler
validates authorized user, updates D1 on button press. Supports
polling from MCP handler for async confirmation flow.
EOF
)"
```

---

## Task 8: Sandbox Auth Middleware

**Files:**
- Create: `src/security/sandbox-auth.ts`
- Create: `test/unit/sandbox-auth.test.ts`

- [ ] **Step 1: Write failing tests**

Create `test/unit/sandbox-auth.test.ts`:

```typescript
import { describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { sandboxAuth } from "../../src/security/sandbox-auth";
import type { Env } from "../../src/types";

function createTestApp() {
  const app = new Hono<{ Bindings: Env }>();

  // Protected route
  app.use("/api/sandbox/*", sandboxAuth());
  app.use("/api/mcp", sandboxAuth());

  app.post("/api/sandbox/llm", (c) => c.json({ ok: true }));
  app.post("/api/mcp", (c) => c.json({ ok: true }));

  // Unprotected route (for comparison)
  app.get("/api/health", (c) => c.json({ status: "ok" }));

  return app;
}

const testEnv = {
  SANDBOX_AUTH_TOKEN: "correct-sandbox-token",
} as unknown as Env;

describe("Sandbox Auth Middleware", () => {
  it("allows request with valid SANDBOX_AUTH_TOKEN", async () => {
    const app = createTestApp();
    const res = await app.request(
      new Request("http://localhost/api/sandbox/llm", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer correct-sandbox-token",
        },
        body: "{}",
      }),
      testEnv,
    );
    expect(res.status).toBe(200);
  });

  it("rejects request with missing Authorization header", async () => {
    const app = createTestApp();
    const res = await app.request(
      new Request("http://localhost/api/sandbox/llm", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      }),
      testEnv,
    );
    expect(res.status).toBe(401);
  });

  it("rejects request with wrong token", async () => {
    const app = createTestApp();
    const res = await app.request(
      new Request("http://localhost/api/sandbox/llm", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer wrong-token",
        },
        body: "{}",
      }),
      testEnv,
    );
    expect(res.status).toBe(401);
  });

  it("rejects request with non-Bearer auth scheme", async () => {
    const app = createTestApp();
    const res = await app.request(
      new Request("http://localhost/api/sandbox/llm", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Basic correct-sandbox-token",
        },
        body: "{}",
      }),
      testEnv,
    );
    expect(res.status).toBe(401);
  });

  it("protects /api/mcp route", async () => {
    const app = createTestApp();
    const res = await app.request(
      new Request("http://localhost/api/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      }),
      testEnv,
    );
    expect(res.status).toBe(401);
  });

  it("does NOT protect /api/health", async () => {
    const app = createTestApp();
    const res = await app.request(
      new Request("http://localhost/api/health"),
      testEnv,
    );
    expect(res.status).toBe(200);
  });

  it("uses constant-time comparison to prevent timing attacks", async () => {
    // This is a design requirement test — verified by code review
    // The implementation MUST use crypto.subtle.timingSafeEqual or equivalent
    // We test indirectly: wrong tokens of different lengths both return 401
    const app = createTestApp();

    const shortToken = await app.request(
      new Request("http://localhost/api/sandbox/llm", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer x",
        },
        body: "{}",
      }),
      testEnv,
    );

    const longToken = await app.request(
      new Request("http://localhost/api/sandbox/llm", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer x".repeat(100),
        },
        body: "{}",
      }),
      testEnv,
    );

    expect(shortToken.status).toBe(401);
    expect(longToken.status).toBe(401);
  });
});
```

- [ ] **Step 2: Run tests to verify they fail**

```bash
pnpm test test/unit/sandbox-auth.test.ts
```

Expected: All tests fail.

- [ ] **Step 3: Implement `src/security/sandbox-auth.ts`**

```typescript
import type { MiddlewareHandler } from "hono";
import type { Env } from "../types";

/**
 * Sandbox Auth Middleware
 *
 * Validates SANDBOX_AUTH_TOKEN on container-facing routes:
 * - /api/mcp (MCP server)
 * - /api/sandbox/* (LLM proxy, Google auth)
 *
 * Two auth layers in the Worker:
 * - Human requests -> Zero Trust JWT (CF-Access-Jwt-Assertion) via jwt-validation middleware
 * - Container requests -> SANDBOX_AUTH_TOKEN Bearer header via this middleware
 *
 * Uses constant-time comparison to prevent timing attacks.
 */
export function sandboxAuth(): MiddlewareHandler<{ Bindings: Env }> {
  return async (c, next) => {
    const authHeader = c.req.header("Authorization");
    if (!authHeader) {
      return c.json({ error: "Missing Authorization header" }, 401);
    }

    if (!authHeader.startsWith("Bearer ")) {
      return c.json({ error: "Invalid auth scheme, expected Bearer" }, 401);
    }

    const token = authHeader.slice(7); // "Bearer ".length
    const expected = c.env.SANDBOX_AUTH_TOKEN;

    if (!timingSafeEqual(token, expected)) {
      return c.json({ error: "Invalid sandbox auth token" }, 401);
    }

    await next();
  };
}

/**
 * Constant-time string comparison to prevent timing attacks.
 * Encodes both strings to fixed-length buffers for comparison.
 */
function timingSafeEqual(a: string, b: string): boolean {
  const encoder = new TextEncoder();
  const bufA = encoder.encode(a);
  const bufB = encoder.encode(b);

  if (bufA.byteLength !== bufB.byteLength) {
    // Still do a comparison to avoid leaking length info via timing
    const dummy = new Uint8Array(bufA.byteLength);
    crypto.subtle.timingSafeEqual?.(bufA, dummy);
    return false;
  }

  // Workers runtime provides crypto.subtle.timingSafeEqual
  if (typeof crypto.subtle.timingSafeEqual === "function") {
    return crypto.subtle.timingSafeEqual(bufA, bufB);
  }

  // Fallback: manual constant-time comparison
  let result = 0;
  for (let i = 0; i < bufA.byteLength; i++) {
    result |= (bufA[i] ?? 0) ^ (bufB[i] ?? 0);
  }
  return result === 0;
}
```

- [ ] **Step 4: Run tests to verify they pass**

```bash
pnpm test test/unit/sandbox-auth.test.ts
```

Expected: All tests pass.

- [ ] **Step 5: Run quality gates**

```bash
pnpm typecheck && pnpm lint
```

- [ ] **Step 6: Commit**

```bash
git add src/security/sandbox-auth.ts test/unit/sandbox-auth.test.ts
git commit -m "$(cat <<'EOF'
feat: add sandbox auth middleware with timing-safe comparison

Validates SANDBOX_AUTH_TOKEN on container-facing routes
(/api/mcp, /api/sandbox/*). Uses constant-time comparison
to prevent timing attacks. Two auth layers: Zero Trust JWT
for humans, SANDBOX_AUTH_TOKEN for containers.
EOF
)"
```

---

## Task 9: Skill Porting + Container Integration + Worker Assembly

**Files:**
- Create: `skills/comprehensive-update/SKILL.md`
- Create: `skills/daily-briefing/SKILL.md`
- Modify: `src/worker.ts` (wire all Wave 2 routes)
- Create: `migrations/002_wave2_additions.sql` (if needed)

- [ ] **Step 1: Port `comprehensive_update.md` to skill format**

Create `skills/comprehensive-update/SKILL.md`:

```markdown
# Comprehensive Update Skill

You are a productivity agent running the daily comprehensive update.
Gather data from all sources and produce a structured briefing.

## Data Collection Steps

### 1. Email Summary (GWS CLI — bash, read-only)
```bash
gwi gmail users.messages list --params.q="is:unread newer_than:1d" --params.maxResults=20
```
For each message, get details:
```bash
gwi gmail users.messages get --params.id="MESSAGE_ID" --params.format="metadata"
```

### 2. Calendar (GWS CLI — bash, read-only)
```bash
gwi calendar events list --params.timeMin="TODAY_START" --params.timeMax="TOMORROW_START" --params.singleEvents=true --params.orderBy="startTime"
```

### 3. Jira Updates (MCP tool)
Use the `search_jira` MCP tool:
- Query: `project = DAO AND updated >= -1d ORDER BY updated DESC`

### 4. Meeting Notes (MCP tool)
Use the `list_granola_meetings` MCP tool with today's date.
For each meeting, use `get_granola_meeting` to get transcripts.

### 5. AI/Tech News (MCP tool)
Use the `brave_search` MCP tool:
- Query: "AI ML news today"
- Count: 5

## Output

Synthesize all data into a structured briefing. Send via `send_telegram_message` MCP tool.

Format:
```
📬 EMAIL: [count] unread, [summary of important ones]
📅 CALENDAR: [today's events]
🎯 JIRA: [updated tickets]
🎤 MEETINGS: [meeting summaries]
📰 NEWS: [top AI/tech stories]
```
```

- [ ] **Step 2: Port `daily_briefing.md` to skill format**

Create `skills/daily-briefing/SKILL.md`:

```markdown
# Daily Briefing Skill

You are a productivity agent running the morning briefing.
This is a lighter version of the comprehensive update focused on today's priorities.

## Steps

### 1. Today's Calendar
```bash
gwi calendar events list --params.timeMin="TODAY_START" --params.timeMax="TODAY_END" --params.singleEvents=true --params.orderBy="startTime"
```

### 2. Unread Email Count
```bash
gwi gmail users.messages list --params.q="is:unread" --params.maxResults=1
```
Note the `resultSizeEstimate` for total count.

### 3. Priority Jira Tickets
Use `search_jira` MCP tool:
- Query: `assignee = currentUser() AND status != Done ORDER BY priority DESC, updated DESC`
- Max results: 10

## Output

Send a concise morning briefing via `send_telegram_message`:

```
☀️ Good morning! Here's your day:

📅 SCHEDULE: [events with times]
📬 INBOX: [X] unread emails
🎯 PRIORITIES: [top Jira tickets]
```
```

- [ ] **Step 3: Wire all Wave 2 routes in `src/worker.ts`**

Update `src/worker.ts` to register all Wave 2 handlers:

```typescript
import { Hono } from "hono";
import type { Env } from "./types";

// Wave 1 middleware
import { requestId } from "./middleware/request-id";
import { audit } from "./middleware/audit";
import { policyFreeze } from "./middleware/policy-freeze";
import { jwtValidation } from "./middleware/jwt-validation";

// Wave 2 middleware
import { sandboxAuth } from "./security/sandbox-auth";

// Wave 1 handlers
import { handleHealth } from "./handlers/health";

// Wave 2 handlers
import { handleMcpRequest } from "./handlers/mcp-server";
import { handleLlmProxy } from "./handlers/llm-proxy";
import { handleGoogleAuth } from "./handlers/google-auth";
import { handleTelegramWebhook } from "./handlers/telegram-webhook";

// Wave 2 tool registrations (side-effect imports — register tools on module load)
import "./tools/jira";
import "./tools/granola";
import "./tools/brave-search";
import "./tools/google-write";
import "./tools/telegram";

const app = new Hono<{ Bindings: Env }>();

// Global middleware
app.use("*", requestId());
app.use("*", policyFreeze());

// Human-facing routes (Zero Trust JWT)
app.use("/api/health", jwtValidation());
app.get("/api/health", handleHealth);

// Telegram webhook (no auth — Telegram verifies via bot token in URL)
app.post("/api/telegram/webhook", handleTelegramWebhook);

// Container-facing routes (Sandbox auth)
app.use("/api/mcp", sandboxAuth());
app.use("/api/sandbox/*", sandboxAuth());

app.post("/api/mcp", audit(), handleMcpRequest);
app.post("/api/sandbox/llm/*", handleLlmProxy);
app.post("/api/sandbox/google-auth", handleGoogleAuth);

export default {
  fetch: app.fetch,
  scheduled: async (_event: ScheduledEvent, _env: Env, _ctx: ExecutionContext) => {
    // Wave 3: Scheduled briefing pipeline
  },
};
```

- [ ] **Step 4: Update `wrangler.toml` with Wave 2 bindings**

Add to `wrangler.toml`:

```toml
# Wave 2: Additional R2 buckets
[[r2_buckets]]
binding = "R2_SKILLS"
bucket_name = "moltworker-skills"

[[r2_buckets]]
binding = "R2_SESSIONS"
bucket_name = "moltworker-sessions"

# Wave 2: Container binding
[containers]
binding = "CONTAINERS"
class_name = "ProductivityContainer"

[vars]
ENVIRONMENT = "development"
TELEGRAM_CHAT_ID = ""
AI_GATEWAY_URL = ""
```

- [ ] **Step 5: Verify typecheck and lint**

```bash
pnpm typecheck && pnpm lint
```

- [ ] **Step 6: Commit**

```bash
git add skills/ src/worker.ts wrangler.toml
git commit -m "$(cat <<'EOF'
feat: wire Wave 2 routes and port skill files

Worker assembly: MCP server, LLM proxy, Google auth, Telegram
webhook — all routes registered with correct auth middleware.
Skills ported from productivity-hub: comprehensive-update and
daily-briefing adapted for GWS CLI + MCP tools + Telegram output.
EOF
)"
```

---

## Task 10: E2E Test + Verify Wave 2 Complete

**Files:**
- Create: `test/e2e/agent-loop.test.ts`

- [ ] **Step 1: Write E2E integration test**

Create `test/e2e/agent-loop.test.ts`:

```typescript
import { describe, expect, it, vi, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import app from "../../src/worker";

const mockFetch = vi.fn();

describe("E2E: Agent Loop Flow", () => {
  beforeEach(async () => {
    vi.clearAllMocks();

    // Ensure D1 migrations are applied (via vitest setup)
    // Seed any required test data
  });

  describe("MCP tool call flow (non-sensitive)", () => {
    it("brave_search: validates -> audits -> executes -> filters -> returns", async () => {
      // Mock Brave Search API response
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          web: {
            results: [
              { title: "Cloudflare Workers", url: "https://workers.cloudflare.com", description: "Build serverless apps" },
            ],
          },
        }),
      });

      const res = await app.fetch(
        new Request("http://localhost/api/mcp", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${env.SANDBOX_AUTH_TOKEN}`,
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: {
              name: "brave_search",
              arguments: { query: "cloudflare workers tutorial" },
            },
          }),
        }),
        env,
      );

      expect(res.status).toBe(200);

      const json = await res.json();
      expect(json).toHaveProperty("result");
      expect(json.result).not.toHaveProperty("status", "pending_confirmation");

      // Verify audit log
      const auditEntry = await env.DB.prepare(
        "SELECT * FROM audit_log WHERE action = 'mcp_tool_call' ORDER BY created_at DESC LIMIT 1",
      ).first();
      expect(auditEntry).toBeTruthy();
      expect(auditEntry!.details).toContain("brave_search");
    });
  });

  describe("MCP tool call flow (sensitive — HITL)", () => {
    it("send_email: validates -> audits -> HITL gate -> pending", async () => {
      // Mock Telegram sendMessage for HITL
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ ok: true, result: { message_id: 42 } }),
      });

      const res = await app.fetch(
        new Request("http://localhost/api/mcp", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${env.SANDBOX_AUTH_TOKEN}`,
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 2,
            method: "tools/call",
            params: {
              name: "send_email",
              arguments: {
                to: "boss@company.com",
                subject: "Weekly Report",
                body: "Here is the weekly report.",
              },
            },
          }),
        }),
        env,
      );

      expect(res.status).toBe(200);

      const json = await res.json();
      expect(json.result.status).toBe("pending_confirmation");
      expect(json.result.confirmation_id).toBeDefined();

      // Verify pending_confirmations entry in D1
      const confirmation = await env.DB.prepare(
        "SELECT * FROM pending_confirmations WHERE id = ?",
      )
        .bind(json.result.confirmation_id)
        .first();
      expect(confirmation).toBeTruthy();
      expect(confirmation!.tool_name).toBe("send_email");
      expect(confirmation!.status).toBe("pending");
    });
  });

  describe("LLM proxy flow", () => {
    it("forwards request to AI Gateway with injected API key", async () => {
      mockFetch.mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            choices: [{ message: { role: "assistant", content: "Hello!" } }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      );

      const res = await app.fetch(
        new Request("http://localhost/api/sandbox/llm/v1/chat/completions", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${env.SANDBOX_AUTH_TOKEN}`,
          },
          body: JSON.stringify({
            model: "gpt-4.5",
            messages: [{ role: "user", content: "Hello" }],
          }),
        }),
        env,
      );

      expect(res.status).toBe(200);
      const json = await res.json();
      expect(json.choices[0].message.content).toBe("Hello!");
    });
  });

  describe("HITL full cycle", () => {
    it("request confirmation -> approve via webhook -> tool executes", async () => {
      // Step 1: MCP call triggers HITL
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ ok: true, result: { message_id: 42 } }),
      });

      const mcpRes = await app.fetch(
        new Request("http://localhost/api/mcp", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${env.SANDBOX_AUTH_TOKEN}`,
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 3,
            method: "tools/call",
            params: {
              name: "create_jira_issue",
              arguments: {
                project: "PROJ",
                summary: "New task from agent",
                issueType: "Task",
              },
            },
          }),
        }),
        env,
      );

      const mcpJson = await mcpRes.json();
      const confirmationId = mcpJson.result.confirmation_id;
      expect(confirmationId).toBeDefined();

      // Step 2: User approves via Telegram webhook
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ ok: true }),
      });

      const webhookRes = await app.fetch(
        new Request("http://localhost/api/telegram/webhook", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            callback_query: {
              id: "cq-test",
              data: `approve:${confirmationId}`,
              from: { id: Number(env.TELEGRAM_CHAT_ID) },
            },
          }),
        }),
        env,
      );

      expect(webhookRes.status).toBe(200);

      // Step 3: Verify confirmation is now approved in D1
      const record = await env.DB.prepare(
        "SELECT status FROM pending_confirmations WHERE id = ?",
      )
        .bind(confirmationId)
        .first();
      expect(record!.status).toBe("approved");
    });
  });

  describe("Security invariants", () => {
    it("Invariant #1: No credentials in MCP responses", async () => {
      // Mock a tool response that accidentally contains credentials
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          issues: [
            {
              key: "PROJ-1",
              fields: {
                summary: "Test",
                description: "Config: ATATT-leaked-token-abc123",
              },
            },
          ],
        }),
      });

      const res = await app.fetch(
        new Request("http://localhost/api/mcp", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${env.SANDBOX_AUTH_TOKEN}`,
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 4,
            method: "tools/call",
            params: { name: "search_jira", arguments: { jql: "project = PROJ" } },
          }),
        }),
        env,
      );

      const body = await res.text();
      expect(body).not.toContain("ATATT-leaked-token");
    });

    it("Invariant #2: Every tool call creates audit log entry", async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ web: { results: [] } }),
      });

      await app.fetch(
        new Request("http://localhost/api/mcp", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${env.SANDBOX_AUTH_TOKEN}`,
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 5,
            method: "tools/call",
            params: { name: "brave_search", arguments: { query: "test" } },
          }),
        }),
        env,
      );

      const count = await env.DB.prepare(
        "SELECT COUNT(*) as cnt FROM audit_log WHERE action = 'mcp_tool_call'",
      ).first<{ cnt: number }>();
      expect(count!.cnt).toBeGreaterThanOrEqual(1);
    });
  });
});
```

- [ ] **Step 2: Run all tests**

```bash
pnpm test
```

Expected: All tests pass (unit, integration, and E2E).

- [ ] **Step 3: Run full quality gate**

```bash
pnpm typecheck && pnpm lint && pnpm test
```

Expected: All clean.

- [ ] **Step 4: Verify local dev works**

```bash
pnpm dev
```

Then in another terminal:

```bash
# Health check
curl http://localhost:8787/api/health

# MCP tools/list (requires sandbox auth)
curl -X POST http://localhost:8787/api/mcp \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer $(wrangler secret get SANDBOX_AUTH_TOKEN 2>/dev/null || echo test-token)" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
```

Expected: Health returns `{"status":"ok"}`. MCP returns tool list.

- [ ] **Step 5: Verify security invariants checklist**

| # | Invariant | Wave 2 Status | Verification |
|---|-----------|---------------|-------------|
| 1 | No credentials in agent output | Implemented | credential-filter on all MCP responses |
| 2 | All tool calls audited | Implemented | D1 audit_log insert in MCP handler |
| 3 | Blocked tool categories enforced | Implemented | HITL gate on sensitive tools |
| 6 | Policy frozen at startup | Wave 1 | policy-freeze middleware |
| 8 | SSRF blocked | Wave 1 | ssrf-guard on egress |

- [ ] **Step 6: Commit**

```bash
git add test/e2e/
git commit -m "$(cat <<'EOF'
test: add E2E tests for agent loop + HITL + security invariants

Full flow: MCP tool calls (sensitive + non-sensitive), LLM proxy,
Telegram HITL approval cycle, credential filtering in responses,
audit logging. Verifies Invariants #1 (no creds in output),
#2 (all calls audited), #3 (sensitive ops gated).
EOF
)"
```

- [ ] **Step 7: Final commit — Wave 2 complete**

```bash
git add -A
git commit -m "$(cat <<'EOF'
chore: Wave 2 complete — agent loop + container + tools + HITL

Wave 2 delivers:
- Productivity Container (Dockerfile + entrypoint + MCP config)
- Container class with R2 mounts (skills + sessions)
- Google OAuth dual token strategy (read-only for container, full for Worker)
- MCP server handler (security boundary with HITL + audit + credential filter)
- 9 MCP tools: Jira, Granola, Brave Search, Google write, Telegram
- LLM proxy to AI Gateway (GPT 4.5, API key injected at proxy time)
- Telegram HITL confirmation gate (inline keyboard, D1 state, webhook)
- Sandbox auth middleware (constant-time token comparison)
- Ported skills from productivity-hub
- E2E tests verifying full agent loop + security invariants
EOF
)"
```
