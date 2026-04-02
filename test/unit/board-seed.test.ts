import { describe, expect, it } from "vitest";
import { parseTasks } from "../../src/board/seed-tasks";

describe("parseTasks — TASKS.md parser", () => {
	it("parses Critical section correctly", () => {
		const md = `## Critical
- [ ] Task one
- [ ] Task two`;
		const result = parseTasks(md);
		expect(result.tasks).toHaveLength(2);
		expect(result.tasks[0]!.column).toBe("critical");
		expect(result.tasks[0]!.title).toBe("Task one");
		expect(result.tasks[1]!.column).toBe("critical");
		expect(result.tasks[1]!.title).toBe("Task two");
	});

	it("parses checked items as done", () => {
		const md = `## Critical
- [ ] Open task
- [x] Completed task
- [X] Also completed`;
		const result = parseTasks(md);
		expect(result.tasks).toHaveLength(3);
		expect(result.tasks[0]!.column).toBe("critical");
		expect(result.tasks[0]!.done_at).toBeNull();
		expect(result.tasks[1]!.column).toBe("done");
		expect(result.tasks[1]!.done_at).not.toBeNull();
		expect(result.tasks[2]!.column).toBe("done");
		expect(result.tasks[2]!.done_at).not.toBeNull();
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
		const result = parseTasks(md);
		expect(result.tasks).toHaveLength(5);
		expect(result.tasks[0]!.column).toBe("critical");
		expect(result.tasks[1]!.column).toBe("high");
		expect(result.tasks[2]!.column).toBe("medium");
		expect(result.tasks[3]!.column).toBe("low");
		expect(result.tasks[4]!.column).toBe("someday");
	});

	it("handles empty input", () => {
		expect(parseTasks("").tasks).toHaveLength(0);
		expect(parseTasks("# Tasks\n\nSome text").tasks).toHaveLength(0);
	});

	it("assigns sequential positions within each column", () => {
		const md = `## Critical
- [ ] C1
- [ ] C2
- [ ] C3`;
		const result = parseTasks(md);
		expect(result.tasks[0]!.position).toBe(1);
		expect(result.tasks[1]!.position).toBe(2);
		expect(result.tasks[2]!.position).toBe(3);
	});

	it("assigns sequential positions in done column for checked items across sections", () => {
		const md = `## Critical
- [x] Done1
## High
- [x] Done2`;
		const result = parseTasks(md);
		const doneTasks = result.tasks.filter((t) => t.column === "done");
		expect(doneTasks).toHaveLength(2);
		expect(doneTasks[0]!.position).toBe(1);
		expect(doneTasks[1]!.position).toBe(2);
	});

	it("sets source to 'seed:TASKS.md'", () => {
		const md = `## High
- [ ] Task one`;
		const result = parseTasks(md);
		expect(result.tasks[0]!.source).toBe("seed:TASKS.md");
	});

	it("sets body to empty string", () => {
		const md = `## Low
- [ ] A task`;
		const result = parseTasks(md);
		expect(result.tasks[0]!.body).toBe("");
	});

	it("sets tags to empty JSON array", () => {
		const md = `## Medium
- [ ] A task`;
		const result = parseTasks(md);
		expect(result.tasks[0]!.tags).toBe("[]");
	});

	it("generates unique IDs", () => {
		const md = `## Critical
- [ ] T1
- [ ] T2`;
		const result = parseTasks(md);
		expect(result.tasks[0]!.id).not.toBe(result.tasks[1]!.id);
		expect(result.tasks[0]!.id).toMatch(/^[a-f0-9]{32}$/);
	});

	it("ignores lines that are not task items", () => {
		const md = `## Critical
Some random text
- [ ] Real task
- Not a checkbox item
  - [ ] Indented (not matched)`;
		const result = parseTasks(md);
		expect(result.tasks).toHaveLength(1);
		expect(result.tasks[0]!.title).toBe("Real task");
	});

	it("ignores unknown sections", () => {
		const md = `## Unknown
- [ ] Should be ignored
## High
- [ ] Should be included`;
		const result = parseTasks(md);
		expect(result.tasks).toHaveLength(1);
		expect(result.tasks[0]!.column).toBe("high");
	});

	it("tracks skippedLines for non-checkbox list items under valid sections", () => {
		const md = `## Critical
- [ ] Valid task
* [ ] asterisk task`;
		const result = parseTasks(md);
		expect(result.tasks).toHaveLength(1);
		expect(result.skippedLines).toBe(1);
	});

	it("tracks unknownSections for unrecognized headers", () => {
		const md = `## Urgent
- [ ] Task in unknown section
## High
- [ ] Valid task`;
		const result = parseTasks(md);
		expect(result.tasks).toHaveLength(1);
		expect(result.unknownSections).toContain("Urgent");
	});

	it("parses multi-word section headers (R2 TASKS.md format)", () => {
		const md = `## Now
- [ ] Urgent task
## This Week
- [ ] Weekly task
## Waiting / Follow-up
- [ ] Blocked task
## Backlog / Later
- [ ] Future task`;
		const result = parseTasks(md);
		expect(result.tasks).toHaveLength(4);
		expect(result.tasks[0].column).toBe("critical"); // Now → critical
		expect(result.tasks[1].column).toBe("high"); // This Week → high
		expect(result.tasks[2].column).toBe("medium"); // Waiting / Follow-up → medium
		expect(result.tasks[3].column).toBe("low"); // Backlog / Later → low
	});

	it("ignores Archive and Jira map sections", () => {
		const md = `## Now
- [ ] Active task
## Archive
- [x] Old completed task
## Moltworkers Jira map
- [ ] Not a real task`;
		const result = parseTasks(md);
		expect(result.tasks).toHaveLength(1);
		expect(result.tasks[0].title).toBe("Active task");
		expect(result.unknownSections).toContain("Archive");
		expect(result.unknownSections).toContain("Moltworkers Jira map");
	});
});
