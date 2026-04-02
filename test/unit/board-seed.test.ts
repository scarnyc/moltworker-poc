import { describe, expect, it } from "vitest";
import { parseTasks } from "../../src/board/seed-tasks";

describe("parseTasks — TASKS.md parser", () => {
	it("parses Critical section correctly", () => {
		const md = `## Critical
- [ ] Task one
- [ ] Task two`;
		const tasks = parseTasks(md);
		expect(tasks).toHaveLength(2);
		expect(tasks[0]!.column).toBe("critical");
		expect(tasks[0]!.title).toBe("Task one");
		expect(tasks[1]!.column).toBe("critical");
		expect(tasks[1]!.title).toBe("Task two");
	});

	it("parses checked items as done", () => {
		const md = `## Critical
- [ ] Open task
- [x] Completed task
- [X] Also completed`;
		const tasks = parseTasks(md);
		expect(tasks).toHaveLength(3);
		expect(tasks[0]!.column).toBe("critical");
		expect(tasks[0]!.done_at).toBeNull();
		expect(tasks[1]!.column).toBe("done");
		expect(tasks[1]!.done_at).not.toBeNull();
		expect(tasks[2]!.column).toBe("done");
		expect(tasks[2]!.done_at).not.toBeNull();
	});

	it("handles all 5 priority sections", () => {
		const md = `## Critical
- [ ] C1
## High
- [ ] H1
## Medium
- [ ] M1
## Low
- [ ] L1
## Someday
- [ ] S1`;
		const tasks = parseTasks(md);
		expect(tasks).toHaveLength(5);
		expect(tasks[0]!.column).toBe("critical");
		expect(tasks[1]!.column).toBe("high");
		expect(tasks[2]!.column).toBe("medium");
		expect(tasks[3]!.column).toBe("low");
		expect(tasks[4]!.column).toBe("someday");
	});

	it("handles empty input", () => {
		expect(parseTasks("")).toHaveLength(0);
		expect(parseTasks("# Tasks\n\nSome text")).toHaveLength(0);
	});

	it("assigns sequential positions within each column", () => {
		const md = `## Critical
- [ ] C1
- [ ] C2
- [ ] C3`;
		const tasks = parseTasks(md);
		expect(tasks[0]!.position).toBe(1);
		expect(tasks[1]!.position).toBe(2);
		expect(tasks[2]!.position).toBe(3);
	});

	it("assigns sequential positions in done column for checked items across sections", () => {
		const md = `## Critical
- [x] Done1
## High
- [x] Done2`;
		const tasks = parseTasks(md);
		const doneTasks = tasks.filter((t) => t.column === "done");
		expect(doneTasks).toHaveLength(2);
		expect(doneTasks[0]!.position).toBe(1);
		expect(doneTasks[1]!.position).toBe(2);
	});

	it("sets source to 'seed:TASKS.md'", () => {
		const md = `## High
- [ ] Task one`;
		const tasks = parseTasks(md);
		expect(tasks[0]!.source).toBe("seed:TASKS.md");
	});

	it("sets body to empty string", () => {
		const md = `## Low
- [ ] A task`;
		const tasks = parseTasks(md);
		expect(tasks[0]!.body).toBe("");
	});

	it("sets tags to empty JSON array", () => {
		const md = `## Medium
- [ ] A task`;
		const tasks = parseTasks(md);
		expect(tasks[0]!.tags).toBe("[]");
	});

	it("generates unique IDs", () => {
		const md = `## Critical
- [ ] T1
- [ ] T2`;
		const tasks = parseTasks(md);
		expect(tasks[0]!.id).not.toBe(tasks[1]!.id);
		expect(tasks[0]!.id).toMatch(/^[a-f0-9]{32}$/);
	});

	it("ignores lines that are not task items", () => {
		const md = `## Critical
Some random text
- [ ] Real task
- Not a checkbox item
  - [ ] Indented (not matched)`;
		const tasks = parseTasks(md);
		expect(tasks).toHaveLength(1);
		expect(tasks[0]!.title).toBe("Real task");
	});

	it("ignores unknown sections", () => {
		const md = `## Unknown
- [ ] Should be ignored
## High
- [ ] Should be included`;
		const tasks = parseTasks(md);
		expect(tasks).toHaveLength(1);
		expect(tasks[0]!.column).toBe("high");
	});
});
