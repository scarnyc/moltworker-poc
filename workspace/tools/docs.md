# Documentation Tools

Look up live library documentation and code examples via Context7.

## resolve_library_id
Resolve a package/library name to a Context7-compatible library ID.
Call this FIRST, then pass the result to `query_library_docs`.

**Input:** libraryName (string, required), query (string, required — context for ranking)
**Output:** Matching library IDs with descriptions and snippet counts.
**Credential:** None (public API)
**Policy:** allow (auto-approved)

### Tips
- Use the library's npm/PyPI package name for best results
- The optional query helps rank results (e.g., "routing" for a web framework)
- Library IDs look like `/honojs/hono`, `/vercel/next.js`

## query_library_docs
Fetch up-to-date documentation and code examples for a library.
You MUST call `resolve_library_id` first to get the library ID.

**Input:** libraryId (string, required), query (string, required), tokens (number, optional, default 5000)
**Output:** Documentation excerpts and code examples matching the query.
**Credential:** None (public API)
**Policy:** allow (auto-approved)

### Tips
- Be specific with queries: "Hono middleware CORS setup" > "middleware"
- Default 5000 tokens is usually enough; increase for complex topics
- Results are summarized by the Worker before delivery (large results compressed)
- Use for: API syntax, setup steps, configuration, version migration, CLI usage
