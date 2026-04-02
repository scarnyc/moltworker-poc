# Board Task Management

5 tools for managing the interactive Kanban board. Tasks are stored in D1 and displayed at `/board`.

## Columns
Priority-based: `critical`, `high`, `medium`, `low`, `someday`, `done`

## Tools

### list_board_tasks
List all tasks or filter by column.
- Input: `{ column?: "critical"|"high"|"medium"|"low"|"someday"|"done" }`
- No HITL required

### create_board_task
Create a new task in a column.
- Input: `{ title: string, column: string, body?: string, tags?: string[] }`
- HITL required (Telegram approval)
- Returns ActionReceipt

### update_board_task
Update an existing task's title, body, or tags.
- Input: `{ taskId: string, title?: string, body?: string, tags?: string[] }`
- HITL required (Telegram approval)
- Returns ActionReceipt

### move_board_task
Move a task to a different priority column.
- Input: `{ taskId: string, column: string }`
- No HITL required

### complete_board_task
Move a task to the Done column.
- Input: `{ taskId: string }`
- No HITL required

## Examples

"Add a task to check the deployment logs" →
```
create_board_task({ title: "Check deployment logs", column: "high" })
```

"Move MOL-8 to done" →
First list to find the ID, then:
```
complete_board_task({ taskId: "abc123" })
```

"What's on my critical list?" →
```
list_board_tasks({ column: "critical" })
```

## Budget
- create_board_task: 10 per session
- update_board_task: 15 per session
