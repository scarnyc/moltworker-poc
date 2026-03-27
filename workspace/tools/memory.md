# Memory & Workspace Tools

## mem_observe
Write a memory observation (diary entry). Called at end of each session and when capturing important patterns.
**Input:** title (string), content (string), category (string: task|chat|insight|error)
**Policy:** allow

## mem_search
Search memory entries using natural language query. Uses hybrid FTS + Vectorize.
**Input:** query (string), limit (number, optional)
**Policy:** allow

## workspace_ls
List files in the R2-backed workspace directory.
**Input:** path (string, optional — relative to workspace root)
**Policy:** allow

### Tips
- mem_observe is never pruned from context (deny-pruning list)
- mem_search is never pruned from context (deny-pruning list)
- Always mem_observe before session ends or when context pressure signals appear
