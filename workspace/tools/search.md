# Search Tools

## brave_search
Search the web using Brave Search API.

**Input:** query (string, required), count (number, optional, default 5)
**Output:** Search results with title, URL, description per result.
**Credential:** BRAVE_SEARCH_KEY (injected by Worker)
**Policy:** allow (auto-approved)

### Tips
- Use specific queries with quotes for exact matches
- count=3-5 is usually sufficient — more results = more context consumed
- Results are summarized by the Worker before delivery (large results compressed)
