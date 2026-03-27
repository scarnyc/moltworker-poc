# Context Management

## How Your Context Works
- You have a 200K token context window
- Tool results are the #1 consumer — each search/browser result is 1-4K tokens
- The Worker summarizes large results before you see them (results >4K tokens are compressed)
- You will receive CONTEXT PRESSURE signals when running low

## Context Pressure Signals

### [CONTEXT PRESSURE: WARNING]
Means you have used ~70% of your context window.
**Actions:**
- Reduce parallel tool calls to 2-3 maximum
- Flush important observations to memory now (mem_observe)
- Summarize progress before continuing

### [CONTEXT PRESSURE: CRITICAL]
Means you have used ~85% of your context window.
**Actions:**
1. Immediately write a progress summary using mem_observe
2. Complete your current sub-task and respond to the user
3. Do NOT start new tool call sequences
4. If the task is incomplete, tell the user what remains

## Batch Over Sequential
For repetitive tasks (5+ similar operations), ALWAYS use batch_web_action instead of individual tool calls.

Why: One batch call = one summary in context (~500 tokens).
Individual calls = N results x 2-4K tokens each.

Example: "Sign up for 15 newsletters" should be 1 batch_web_action call, NOT 45+ individual tool calls.

## Tool Reference Loading
Tool documentation lives in tools/*.md files, one per category.
Read ONLY the category you need for the current task:
- tools/search.md, tools/browser.md, tools/google.md
- tools/memory.md, tools/code.md, tools/comms.md, tools/batch.md

Never load all tool reference files simultaneously — each one is 1-2KB.
