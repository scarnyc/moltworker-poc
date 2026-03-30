import { describe, expect, it } from "vitest";
import {
	extractWorkspaceDiff,
	shouldValidateWorkspace,
} from "../../src/handlers/delegation-callback";

describe("workspace validation in delegation callback", () => {
	it("extractWorkspaceDiff returns diff string from payload", () => {
		const payload = {
			sessionId: "sess-123",
			exitCode: 0,
			workspaceDiff: "diff --git a/SOUL.md\n+new line",
		};
		expect(extractWorkspaceDiff(payload)).toBe("diff --git a/SOUL.md\n+new line");
	});

	it("extractWorkspaceDiff returns empty string when field missing", () => {
		const payload = { sessionId: "sess-123", exitCode: 0 };
		expect(extractWorkspaceDiff(payload)).toBe("");
	});

	it("extractWorkspaceDiff returns empty string for non-string value", () => {
		const payload = { sessionId: "sess-123", workspaceDiff: 42 };
		expect(extractWorkspaceDiff(payload)).toBe("");
	});

	it("shouldValidateWorkspace returns true when diff contains behavioral files", () => {
		expect(shouldValidateWorkspace("diff --git a/SOUL.md b/SOUL.md")).toBe(true);
		expect(shouldValidateWorkspace("diff --git a/agents/red-lines.md b/agents/red-lines.md")).toBe(
			true,
		);
		expect(shouldValidateWorkspace("diff --git a/tools/search.md b/tools/search.md")).toBe(true);
		expect(shouldValidateWorkspace("diff --git a/USER.md b/USER.md")).toBe(true);
	});

	it("shouldValidateWorkspace returns false for non-behavioral files", () => {
		expect(shouldValidateWorkspace("diff --git a/TASKS.md b/TASKS.md")).toBe(false);
		expect(shouldValidateWorkspace("diff --git a/PROGRESS.md b/PROGRESS.md")).toBe(false);
		expect(shouldValidateWorkspace("diff --git a/notes.md b/notes.md")).toBe(false);
	});

	it("shouldValidateWorkspace returns false for empty diff", () => {
		expect(shouldValidateWorkspace("")).toBe(false);
	});

	it("shouldValidateWorkspace returns false for whitespace-only diff", () => {
		expect(shouldValidateWorkspace("   \n  ")).toBe(false);
	});
});
