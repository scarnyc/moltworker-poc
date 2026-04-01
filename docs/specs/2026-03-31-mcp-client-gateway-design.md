# MCP Client Gateway — External MCP Server Integration

**Date**: 2026-03-31
**JIRA**: MOL-65
**Status**: Design

## Context

OpenClaw (Achilles) currently has 2 MCP servers:
1. **moltworker** — Worker bridge (38 tools, full security pipeline)
2. **local** — Container-native (2 tools: `container_shell`, `container_git`)

All external service calls route through the Worker's 13 security invariants. There is no mechanism for OC to access third-party MCP servers (like Context7 for library documentation) without bypassing this security boundary.

**Problem**: OC needs access to external MCP servers (starting with Context7 for library docs during code tasks) while maintaining all security invariants.

**Trigger**: MOL-65 — "Integrate helpful MCP servers for Openclaw (including context7)"

## Decision: Worker MCP Client Pattern

The Worker gains MCP client capability — it acts as both:
- **MCP server** (existing) for agents connecting to it
- **MCP client** (new) for forwarding calls to external MCP servers

External tools register in the same `TOOL_REGISTRY` as local tools. The full 13-invariant security pipeline applies to every call, regardless of whether the tool executes locally or proxies to an external server.

### Architecture

```
┌─────────────┐
│   OpenClaw   │  (container)
│   (Agent)    │
└──────┬───────┘
       │  JSON-RPC 2.0 via mcp-bridge.js
       ▼
┌──────────────────────────────────────────────┐
│              Worker MCP Server                │
│  ┌─────────────────────────────────────────┐ │
│  │        Security Pipeline                 │ │
│  │  injection scan → audit → rate limit →   │ │
│  │  loop guard → policy → timeout →         │ │
│  │  cred filter → PII scrub → size cap      │ │
│  └──────────┬──────────────┬───────────────┘ │
│             │              │                  │
│   ┌─────────▼─────┐  ┌────▼──────────────┐  │
│   │  Local Tools   │  │  MCP Client       │  │
│   │  (38 tools)    │  │  Gateway          │  │
│   │  brave, jira,  │  │  (new module)     │  │
│   │  google, etc.  │  │                   │  │
│   └────────────────┘  └────┬──────────────┘  │
│                            │                  │
└────────────────────────────┼──────────────────┘
                             │  Streamable HTTP
                             ▼
                    ┌─────────────────┐
                    │  Context7 MCP   │
                    │  (remote)       │
                    │  mcp.context7   │
                    │  .com/mcp       │
                    └─────────────────┘
```

### Why Not Other Approaches

| Approach | Why Not |
|----------|---------|
| **Container-native stdio** | Bypasses all 13 security invariants. No audit trail. Breaks the security model. |
| **CF MCP Portal as gateway** | Only provides ~3/13 invariants (tool filtering, registered URLs, per-tool logging). Missing: audit hash chain, injection scan, PII scrub, loop guard, rate limiting, credential filter. |
| **Deploy Context7 as own Worker** | Unnecessary complexity. Context7 already has a remote endpoint. |

### Multi-Agent Future

This pattern scales to multi-agent: all agents connect to the same Worker MCP endpoint, which proxies to any number of external MCP backends. The Worker remains the single security boundary.

For OAuth-requiring services (GitHub, Slack), a CF MCP Portal can serve as a backend aggregator — the Worker connects to the Portal as just another external MCP server.

## Scope: Context7 as First External Backend

Context7 provides 2 tools:
- `resolve_library_id` — Resolve a library name to a Context7-compatible library ID
- `query_library_docs` — Fetch documentation and code examples for a library

Both are read-only documentation lookups. No credentials required. No side effects.

**Note**: Tool names are mapped from Context7's kebab-case (`resolve-library-id`) to our snake_case convention (`resolve_library_id`) for consistency with the existing 38 tools.

## Design

### 1. New Module: `src/mcp-client/`

**`client.ts`** — MCP client manager

```typescript
// Manages connections to external MCP servers via Streamable HTTP
export class McpClientGateway {
  // Connect to an external MCP server
  async connect(serverName: string, url: string, headers?: Record<string, string>): Promise<void>

  // Call a tool on an external MCP server
  async callTool(serverName: string, toolName: string, args: Record<string, unknown>): Promise<ToolResult>

  // Disconnect from an external MCP server
  async disconnect(serverName: string): Promise<void>
}
```

**`external-servers.ts`** — External server registry (configuration)

```typescript
export interface ExternalMcpServer {
  name: string;           // Unique server name (e.g., "context7")
  url: string;            // Remote MCP endpoint
  service: string;        // Service category for audit (e.g., "external:context7")
  headers?: Record<string, string>;  // Auth headers if needed
  timeout?: number;       // Per-call timeout (default 30s)
}

export const EXTERNAL_MCP_SERVERS: ExternalMcpServer[] = [
  {
    name: "context7",
    url: "https://mcp.context7.com/mcp",
    service: "external:context7",
    timeout: 15_000,
  },
];
```

### 2. Static Tool Registration

Context7's 2 tools are defined statically in `src/tools/context7.ts` with Zod schemas matching Context7's API. Their handlers proxy through the MCP client gateway.

**`src/tools/context7.ts`**

```typescript
export const resolveLibraryIdTool = {
  name: "resolve_library_id",
  description: "Resolve a package/library name to a Context7-compatible library ID for documentation lookup",
  inputSchema: z.object({
    libraryName: z.string().min(1).describe("Library name to search for"),
    query: z.string().optional().describe("Optional context about what you need help with"),
  }),
  requiresHitl: false,
  service: "external:context7",
  handler: async (args: { libraryName: string; query?: string }, env: unknown) => {
    // Proxy to Context7 via MCP client gateway
  },
};

export const queryLibraryDocsTool = {
  name: "query_library_docs",
  description: "Fetch up-to-date documentation and code examples for a library. Call resolve_library_id first to get the library ID.",
  inputSchema: z.object({
    libraryId: z.string().min(1).describe("Context7-compatible library ID (e.g., '/mongodb/docs')"),
    query: z.string().min(1).describe("Specific question or topic to search for"),
    tokens: z.number().optional().describe("Max tokens of documentation to retrieve (default: 5000)"),
  }),
  requiresHitl: false,
  service: "external:context7",
  handler: async (args: { libraryId: string; query: string; tokens?: number }, env: unknown) => {
    // Proxy to Context7 via MCP client gateway
  },
};
```

### 3. Registration in `register-all.ts`

Add Context7 tools to the `ALL_TOOLS` array:

```typescript
// Context7 Documentation (2 tools — external MCP, read-only)
asToolDef(resolveLibraryIdTool, "external:context7"),
asToolDef(queryLibraryDocsTool, "external:context7"),
```

**Tool count increases from 38 to 40.**

### 4. Tool Policy

Both Context7 tools are `allow` (read-only, no credentials, no side effects):

```typescript
// In tool-policy.ts
resolve_library_id: "allow",
query_library_docs: "allow",
```

### 5. Timeout Configuration

Add to `TOOL_TIMEOUTS` in `mcp-server.ts`:

```typescript
resolve_library_id: 15_000,
query_library_docs: 15_000,
```

### 6. MCP Client Implementation

The gateway uses `fetch()` with Streamable HTTP transport (not the full MCP SDK, to avoid bundling complexity in Workers). Context7's Streamable HTTP endpoint accepts standard JSON-RPC 2.0 over HTTP POST — same protocol our MCP server speaks.

Implementation approach:
- **HTTP POST** to `https://mcp.context7.com/mcp` with JSON-RPC 2.0 body
- Content-Type: `application/json`
- Response: JSON-RPC 2.0 response body
- No session management needed (stateless tool calls)

This is simpler than using the full MCP SDK client — just `fetch()` with the right headers and body format. The MCP protocol over Streamable HTTP is essentially JSON-RPC 2.0 over HTTP POST for tool calls.

### 7. SSRF Validation

Context7's URL (`https://mcp.context7.com`) must pass `validateEgressDestination()` (Invariant #8). The domain is not on the blocklist and is not a private IP, so it passes. No changes to network policy needed.

### 8. Workspace Documentation

Add `workspace/tools/docs.md`:

```markdown
# Documentation Tools

## resolve_library_id
Resolve a package name to a library ID for documentation lookup.
Use this before `query_library_docs`.

## query_library_docs
Fetch up-to-date documentation and code examples.
Call resolve_library_id first to get the library ID.
```

Sync to R2 so OC discovers the tools in workspace startup.

### 9. Test Updates

- **Tool count tests**: Update `tool-policy.test.ts`, `owasp-assessment.test.ts`, `browser-tools.test.ts` from 38 to 40
- **New test file**: `test/unit/context7.test.ts` — Zod schema validation, handler proxy behavior, error handling
- **New test file**: `test/unit/mcp-client.test.ts` — Gateway connection, tool call proxying, timeout handling, error responses
- **Integration test**: Context7 tool call through the full security pipeline (mocked external endpoint)

## Security Considerations

| Invariant | Impact |
|-----------|--------|
| #1 Credential filter | Applied to Context7 responses — unlikely to contain credentials but defense-in-depth |
| #2 Audit | Context7 calls audited in D1 with service="external:context7" |
| #3 Tool policy | Both tools are `allow` — no HITL gate |
| #8 SSRF | Context7 URL validated against blocklist |
| #9 Rate limiting | Context7 calls count toward session rate limit |
| #10 PII scrub | Applied to Context7 responses |
| #11 Loop guard | Repeated identical Context7 calls tracked |
| #13 Injection scan | Context7 tool args scanned; responses scanned before delivery |

Context7 responses contain library documentation — low risk for credential leakage or PII. But all filters apply regardless (defense-in-depth).

## Future Extensions

The MCP client gateway pattern extends to:
- **GitHub MCP** — PR creation, issue management (needs PAT, `ask` policy)
- **CF API MCP (Code Mode)** — Infrastructure self-management (needs CF token, `ask` policy)
- **AI Gateway Logs MCP** — Self-improvement feedback loop (needs CF token, `allow` policy)
- **CF MCP Portal** — OAuth aggregator for multiple services (Worker connects to Portal as a backend)

Each new server adds:
1. Entry in `EXTERNAL_MCP_SERVERS`
2. Static tool definitions (or KV-cached dynamic discovery for servers with many tools)
3. Tool policy entries
4. Timeout configuration
5. Workspace documentation

## Out of Scope

- CF MCP Portal integration (separate ticket)
- GitHub, Slack, CF API MCP servers (separate tickets)
- Dynamic tool discovery via KV cache (needed when adding servers with many tools)
- OAuth flow for external MCP servers (needed for GitHub, Slack)
- Container-native stdio MCP servers (rejected — bypasses security)
