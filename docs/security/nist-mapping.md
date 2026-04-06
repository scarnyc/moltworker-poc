# NIST 800-53 Controls Mapping -- moltworker-poc

Mapping of the 13 security invariants to NIST 800-53 Rev 5 controls.

| NIST Control | Description | Invariant(s) | Implementation Evidence |
|---|---|---|---|
| AC-3 | Access Enforcement | #3, #6 | `tool-policy.ts` (three-tier deny/ask/allow), `createPolicyFreezeMiddleware()` freezes policy at startup |
| AC-6 | Least Privilege | #3, #12 | Tool approval modes (deny by default), `path-whitelist.ts` restricts container file access |
| AU-2 | Audit Events | #2 | `AuditLogger` in `mcp-server.ts`, D1 `audit_log` table, `auditMiddleware` on `/api/mcp` |
| AU-3 | Content of Audit Records | #2, #7 | `AuditEntry` type: `request_id`, `action`, `actor`, `details`, `timestamp`, `prev_hash`, `entry_hash` |
| AU-10 | Non-repudiation | #7 | Tamper-evident SHA-256 hash chain in `audit-logger.ts` (GENESIS anchor, batch insert) |
| IA-5 | Authenticator Management | #1, #5 | `credential-filter.ts` strips patterns before agent output, `credential-scope.ts` binds creds to domains |
| SC-4 | Information in Shared Resources | #4, #5 | `memory-caps.ts` (256KB/entry, 10MB/session), credential scan before R2/KV persistence |
| SC-7 | Boundary Protection | #8, #9 | `ssrf-guard.ts` blocks private IPs, `network-policy.ts` (12 allowed, 9 denied exfiltration domains) |
| SC-8 | Transmission Confidentiality | -- | HTTPS-only enforcement in `ssrf-guard.ts`, `WORKER_URL` validated as HTTPS in `openclaw-container.ts` |
| SC-13 | Cryptographic Protection | #7 | SHA-256 hash chain for audit integrity, `timing-safe.ts` constant-time comparison for auth tokens |
| SI-4 | System Monitoring | #11, #13 | `loop-guard.ts` (warn@3, block@5), `prompt-injection.ts` result scanner, OTel tracing |
| SI-10 | Information Input Validation | #12 | Zod schemas on all 50 registered tools, `path-whitelist.ts`, Zod `.regex()` on URL/ID path segments |
| SI-15 | Information Output Filtering | #1, #10, #13 | `credential-filter.ts`, `pii-filter.ts`, `scanToolResult()` injection scanner with trust-level delimiters |

## Supply Chain Audit

```
pnpm audit --production (2026-04-06): No known vulnerabilities found
```

## Test Coverage Summary

| Test Suite | Focus | Tests |
|---|---|---|
| `security-pentest.test.ts` | Path traversal, SSRF, prompt injection, credential/PII leakage, rate limiting, loop guard | 20+ |
| `owasp-assessment.test.ts` | ASI01-ASI06, ASI09: Zod schemas, policy entries, approval modes, conditional rules, audit | 20+ |
| `jwt-attacks.test.ts` | Algorithm confusion, expired tokens, missing claims, audience mismatch, signature attacks | 15+ |
| `api-security.test.ts` | Auth enforcement, path traversal, HTTP method confusion, mass assignment, token leakage | 12+ |
| `container-security.test.ts` | Credential isolation, scoped credentials, URL safety, binding validation | 15+ |
| `sandbox-auth.test.ts` | Bearer token validation, timing-safe comparison, route protection | 7 |

## Invariant-to-Test Traceability

| Invariant | Primary Test Files |
|---|---|
| #1 No credentials in agent output | `security-pentest.test.ts` (credential leakage), `container-security.test.ts` (env isolation) |
| #2 All tool calls audited | `owasp-assessment.test.ts` (ASI09), `audit-logger.test.ts` |
| #3 Blocked tool categories | `owasp-assessment.test.ts` (ASI02, ASI03, ASI06) |
| #4 Memory size caps | `security-pentest.test.ts` (rate limiter) |
| #5 No credentials in memory | `container-security.test.ts` (no real keys in container env) |
| #6 Policy frozen at startup | `owasp-assessment.test.ts` (ASI02 fail-closed) |
| #7 Tamper-evident audit | `audit-logger.test.ts` |
| #8 SSRF blocked | `security-pentest.test.ts` (SSRF attacks, exfiltration domains) |
| #9 Per-session rate limiting | `security-pentest.test.ts` (rate limiter) |
| #10 PII scrubbed | `security-pentest.test.ts` (PII leakage) |
| #11 Loop guard | `security-pentest.test.ts` (loop guard bypass) |
| #12 Path whitelist | `security-pentest.test.ts` (path traversal) |
| #13 Result injection scanner | `security-pentest.test.ts` (prompt injection) |
