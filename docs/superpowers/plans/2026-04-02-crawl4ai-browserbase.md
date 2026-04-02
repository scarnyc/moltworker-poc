# Crawl4AI + Browserbase Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add a `container_web_crawl` tool that gives the OpenClaw agent Crawl4AI-powered web crawling with Browserbase anti-detection browsing.

**Architecture:** Container-local tool following the `container_openclaw_cli` HITL pattern. Python script invoked via `execFile`, Browserbase CDP for remote browsing, Worker approval endpoints for HITL gating.

**Tech Stack:** Python 3 (crawl4ai 0.8.6), Node.js (local-tools.js), TypeScript (Worker handlers), Zod, Hono

**Parallelization:** 3 independent file groups with zero overlap — dispatched as parallel agents in worktrees.

---

## Group A: Container-Side (Agent 1)

### Task A1: Create crawl4ai-runner.py
- Create: `container/crawl4ai-runner.py`

### Task A2: Add container_web_crawl to local-tools.js
- Modify: `container/local-tools.js`

### Task A3: Update Dockerfile
- Modify: `container/Dockerfile`

### Task A4: Add local-tools tests for container_web_crawl
- Modify: `test/unit/local-tools.test.ts`

## Group B: Worker-Side (Agent 2)

### Task B1: Create webcrawl-approval.ts
- Create: `src/handlers/webcrawl-approval.ts`

### Task B2: Register routes in worker.ts
- Modify: `src/handlers/worker.ts`

### Task B3: Add tool policy entry
- Modify: `src/security/tool-policy.ts`

### Task B4: Add env vars to types + propagation sites
- Modify: `src/types.ts`, `src/handlers/telegram-delegation.ts`, `src/handlers/scheduled.ts`

### Task B5: Create webcrawl-approval tests + update policy count
- Create: `test/unit/webcrawl-approval.test.ts`
- Modify: `test/unit/browser-tools.test.ts`

## Group C: Documentation (Agent 3)

### Task C1: Update workspace docs
- Modify: `workspace/tools/browser.md`, `workspace/TOOLS.md`

---

Full design spec: `docs/specs/2026-04-02-crawl4ai-browserbase-design.md`
