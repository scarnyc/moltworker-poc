# Google Docs MCP Tools — Design Spec

**Date:** 2026-04-02
**Status:** Draft
**Motivation:** OpenClaw cannot create or read Google Docs. When asked to create a Google Doc with content (e.g., a job description scraped from a URL), OC has no tool available and falls back to saving a local file in the workspace. This spec adds four Worker-side MCP tools that give OC full Google Docs CRUD capability, gated by the existing HITL approval flow.

---

## Scope

Four new Worker-side MCP tools following the established `google-read.ts` / `google-write.ts` pattern:

| Tool | Tier | Token | Description |
|------|------|-------|-------------|
| `google_docs_read` | allow | read-only | Read a Google Doc by ID/URL, return as plain text |
| `google_docs_create` | ask (HITL) | full-scope | Create a new Google Doc with title + optional content |
| `google_docs_append` | ask (HITL) | full-scope | Append text to an existing Google Doc |
| `google_docs_update` | ask (HITL) | full-scope | Replace all body content in an existing Google Doc |

**Out of scope (v1):**
- Markdown-to-Docs formatting (bold, headings, lists) — content is inserted as plain text
- Document sharing / permissions management
- Table, image, or inline object handling in read output
- Google Sheets or Slides

---

## Prerequisites

### OAuth Re-authorization (Manual, One-time)

Current refresh tokens lack the `documents` scope. Scopes are bound at consent time (`google-oauth.ts:34-36`), not at refresh time.

**Steps:**
1. Update `READONLY_SCOPES` in `google-oauth.ts`: add `https://www.googleapis.com/auth/documents.readonly`
2. Update `FULL_SCOPES` in `google-oauth.ts`: add `https://www.googleapis.com/auth/documents`
3. Re-authorize via Google OAuth consent flow requesting ALL scopes (existing + new)
4. `wrangler secret put GOOGLE_REFRESH_TOKEN_READONLY` with the new read-only refresh token
5. `wrangler secret put GOOGLE_FULL_SCOPE_REFRESH_TOKEN` with the new full-scope refresh token

Existing Gmail/Calendar tools are unaffected (superset of scopes).

---

## API Surface

All endpoints use Google Docs API v1 (`https://docs.googleapis.com/v1/documents/...`).

### google_docs_read

**Policy:** `allow` (no HITL)
**Token:** `GOOGLE_REFRESH_TOKEN_READONLY` via `refreshReadOnlyToken()` (uses existing `google-read.ts` token cache)
**Zod schema:**

```typescript
const GoogleDocsReadSchema = z.object({
  documentId: z.string().min(1, "Document ID or URL is required"),
});
```

**Flow:**
1. Parse `documentId` — if it's a full Google Docs URL (`https://docs.google.com/document/d/{id}/...`), extract the ID from path segment 3
2. `GET https://docs.googleapis.com/v1/documents/{documentId}`
3. Walk `body.content[]` → extract `paragraph.elements[].textRun.content` as plain text
4. Return `{ content: "Title: {title}\n\n{bodyText}" }`

**Docs-to-text extraction** (`docsToText(document)`):
- Traverse `body.content` array
- For each `paragraph`: join all `textRun.content` strings
- Skip `sectionBreak`, `table`, `tableOfContents`, `inlineObjectElement` (v1 limitation)
- Result is newline-separated plain text

**Security:** Added to `HIGH_RISK_TOOLS` — Google Docs can contain attacker-controlled content (shared docs with injection patterns). Same risk profile as `google_gmail_list`.

### google_docs_create

**Policy:** `ask` (HITL via Telegram)
**Token:** `GOOGLE_FULL_SCOPE_REFRESH_TOKEN` via `refreshFullScopeToken()`
**Zod schema:**

```typescript
const GoogleDocsCreateSchema = z.object({
  title: z.string().min(1).max(256, "Title too long"),
  content: z.string().max(500_000, "Content too large").optional(),
});
```

**Flow:**
1. Refresh full-scope access token
2. `POST https://docs.googleapis.com/v1/documents` with `{ title }`
3. If `content` provided: `POST https://docs.googleapis.com/v1/documents/{documentId}:batchUpdate` with:
   ```json
   { "requests": [{ "insertText": { "location": { "index": 1 }, "text": "{content}" } }] }
   ```
4. Return `ActionReceipt`:
   - `action: "created"`
   - `resourceId: documentId`
   - `resourceUrl: "https://docs.google.com/document/d/{documentId}/edit"`
   - `verified: true` (doc ID returned)

**Why two API calls?** The `documents.create` endpoint accepts a `body` field but it uses the structured `Document` format (nested paragraph/element objects), not plain text. `insertText` via `batchUpdate` accepts plain strings, which is what an agent produces.

### google_docs_append

**Policy:** `ask` (HITL via Telegram)
**Token:** `GOOGLE_FULL_SCOPE_REFRESH_TOKEN` via `refreshFullScopeToken()`
**Zod schema:**

```typescript
const GoogleDocsAppendSchema = z.object({
  documentId: z.string().min(1, "Document ID or URL is required"),
  content: z.string().min(1).max(500_000, "Content too large"),
});
```

**Flow:**
1. Parse `documentId` (same URL extraction as `google_docs_read`)
2. Refresh full-scope access token
3. `GET` the document to find the end-of-body index:
   - Walk `body.content` to get the last element's `endIndex`
   - Insert at `endIndex - 1` (before the implicit trailing newline)
4. `POST batchUpdate` with `insertText` at the computed index, prepend `\n` to separate from existing content
5. Return `ActionReceipt`:
   - `action: "appended"`
   - `resourceId: documentId`
   - `resourceUrl: "https://docs.google.com/document/d/{documentId}/edit"`

**Off-by-one risk:** The end index must be `endIndex - 1` of the last structural element. Empty docs have a body with a single empty paragraph — `endIndex` = 2, so insert at index 1. Must test with: empty doc, single-paragraph doc, multi-paragraph doc.

### google_docs_update

**Policy:** `ask` (HITL via Telegram)
**Token:** `GOOGLE_FULL_SCOPE_REFRESH_TOKEN` via `refreshFullScopeToken()`
**Zod schema:**

```typescript
const GoogleDocsUpdateSchema = z.object({
  documentId: z.string().min(1, "Document ID or URL is required"),
  content: z.string().min(1).max(500_000, "Content too large"),
});
```

**Flow:**
1. Parse `documentId` (same URL extraction)
2. Refresh full-scope access token
3. `GET` the document to find the body content range
4. `POST batchUpdate` with two requests (order matters — indices shift after delete):
   ```json
   {
     "requests": [
       { "deleteContentRange": { "range": { "startIndex": 1, "endIndex": <bodyEndIndex - 1> } } },
       { "insertText": { "location": { "index": 1 }, "text": "{content}" } }
     ]
   }
   ```
5. Return `ActionReceipt`:
   - `action: "updated"`
   - `resourceId: documentId`
   - `resourceUrl: "https://docs.google.com/document/d/{documentId}/edit"`

**Edge case:** If the doc body is empty (only the implicit paragraph with `endIndex` = 2), skip the `deleteContentRange` and just `insertText`.

---

## Document ID Parsing

Shared utility function `parseDocumentId(input: string): string`:

```typescript
function parseDocumentId(input: string): string {
  // Full URL: https://docs.google.com/document/d/{id}/edit?...
  const urlMatch = input.match(/\/document\/d\/([a-zA-Z0-9_-]+)/);
  if (urlMatch) return urlMatch[1];

  // Bare ID: alphanumeric + hyphens + underscores
  if (/^[a-zA-Z0-9_-]+$/.test(input)) return input;

  throw new Error(`Invalid document ID or URL: ${input}`);
}
```

Used by all four tools. The regex is intentionally simple — Google Doc IDs are alphanumeric with hyphens and underscores.

---

## Registration & Security Integration

### Files to modify:

| File | Change |
|------|--------|
| `src/services/google-oauth.ts` | Add `documents.readonly` to `READONLY_SCOPES`, `documents` to `FULL_SCOPES` |
| `src/tools/google-docs.ts` | **New file** — 4 tools + `docsToText()` + `parseDocumentId()` |
| `src/tools/register-all.ts` | Import + register 4 tools via `asToolDef(tool, "google")`. TOOL_REGISTRY: 46 → **50** |
| `src/security/tool-policy.ts` | Add 4 entries to `DEFAULT_TOOL_POLICY`. Size: 48 → **52** |
| `src/security/prompt-injection.ts` | Add `google_docs_read` to `HIGH_RISK_TOOLS` |
| `src/session/types.ts` | Add budgets: `google_docs_create: 5`, `google_docs_append: 10`, `google_docs_update: 5` |
| `test/unit/owasp-assessment.test.ts` | Update TOOL_REGISTRY size assertion: 46 → **50** |
| `test/unit/browser-tools.test.ts` | Update DEFAULT_TOOL_POLICY size assertion: 48 → **52** |

### No changes needed:

| File | Why |
|------|-----|
| `src/handlers/mcp-server.ts` `extractTargetDomain()` | Already handles `toolName.startsWith("google_")` → `"googleapis.com"` |
| `src/security/credential-scope.ts` | Existing `google` service binding covers `googleapis.com` |
| `src/security/network-policy.ts` | `docs.googleapis.com` passes SSRF validation (public Google domain) |

### Tool policy entries:

```typescript
// Google Docs
google_docs_read: { approvalMode: "allow", owaspCategory: "data-read" },
google_docs_create: { approvalMode: "ask", owaspCategory: "data-write" },
google_docs_append: { approvalMode: "ask", owaspCategory: "data-write" },
google_docs_update: { approvalMode: "ask", owaspCategory: "data-write-destructive" },
```

Note: `google_docs_update` is `data-write-destructive` because it replaces all existing content.

### Tool budgets:

```typescript
google_docs_create: 5,
google_docs_append: 10,
google_docs_update: 5,
```

---

## Workspace Documentation

Update workspace files so OC knows these tools exist:

- `workspace/TOOLS.md` — add Google Docs row to tool summary table
- `workspace/tools/google.md` — add detailed descriptions for all 4 tools with example prompts

Sync to R2 after editing:
```bash
npx wrangler r2 object put "moltworker-workspace/workspace/TOOLS.md" --file workspace/TOOLS.md --remote
npx wrangler r2 object put "moltworker-workspace/workspace/tools/google.md" --file workspace/tools/google.md --remote
```

---

## Testing Strategy

### Unit tests (`test/unit/google-docs.test.ts`):

1. **`parseDocumentId`** — full URL, URL with query params, bare ID, invalid input
2. **`docsToText`** — empty doc, single paragraph, multiple paragraphs, paragraphs with mixed element types (textRun + non-textRun)
3. **`google_docs_read` handler** — mock fetch, verify token refresh, verify SSRF guard call, verify text extraction
4. **`google_docs_create` handler** — mock fetch for both create + batchUpdate calls, verify ActionReceipt fields, verify content-less create skips batchUpdate
5. **`google_docs_append` handler** — mock fetch for GET + batchUpdate, verify correct end index calculation, verify newline prepend
6. **`google_docs_update` handler** — mock fetch for GET + batchUpdate, verify deleteContentRange + insertText order, verify empty-doc edge case skips delete

### Integration points (existing test updates):

- `owasp-assessment.test.ts` — TOOL_REGISTRY size: 46 → 50
- `browser-tools.test.ts` — DEFAULT_TOOL_POLICY size: 48 → 52
- Verify `extractTargetDomain` returns `"googleapis.com"` for all 4 new tool names (existing `startsWith("google_")` test covers this implicitly)

### Manual verification:

1. Deploy to dev
2. Re-authorize OAuth with Docs scopes
3. Create a doc: send message to OC → "create a google doc titled 'Test Doc' with content 'Hello world'"
4. Approve on Telegram
5. Verify doc exists at returned URL
6. Read the doc back: "read that google doc"
7. Append to it: "add 'More content' to that doc"
8. Update it: "replace the content with 'Completely new content'"

---

## Known Limitations (v1)

1. **Plain text only** — content is inserted as unformatted text. No markdown-to-Docs formatting (bold, headings, lists). Future enhancement.
2. **No sharing** — docs are created in the authenticated user's Drive. OC cannot share them with others.
3. **No tables/images in read** — `docsToText` extracts text runs only, skipping tables, images, and inline objects.
4. **500KB content limit** — Zod schema caps content at 500K characters. Google's API limit is ~10MB per request, so this is conservative.

---

## Risk Assessment

| Risk | Likelihood | Impact | Mitigation |
|------|-----------|--------|------------|
| OAuth re-auth fails | Low | Blocker | Document exact consent URL + required scopes |
| Off-by-one in append/update index | Medium | Corrupted doc content | Unit tests with empty, single, multi-paragraph docs |
| Injection via shared doc content | Medium | Agent manipulation | `HIGH_RISK_TOOLS` entry escalates injection scan |
| Google API quota exceeded | Low | Temporary denial | Tool budgets (5-10/session) well under 300 req/min quota |
| Large doc read overwhelming context | Low | Context pollution | 512KB output cap already in MCP pipeline |
