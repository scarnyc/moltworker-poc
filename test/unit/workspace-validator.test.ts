import { afterEach, describe, expect, it, vi } from "vitest";
import {
	validateWorkspaceEdits,
	BEHAVIORAL_FILES,
	type WorkspaceValidationResult,
} from "../../src/handlers/workspace-validator";

describe("workspace-validator", () => {
	afterEach(() => vi.restoreAllMocks());

	it("BEHAVIORAL_FILES includes all identity/behavior files", () => {
		expect(BEHAVIORAL_FILES).toContain("SOUL.md");
		expect(BEHAVIORAL_FILES).toContain("USER.md");
		expect(BEHAVIORAL_FILES).toContain("HEARTBEAT.md");
		expect(BEHAVIORAL_FILES).toContain("BOOTSTRAP.md");
		expect(BEHAVIORAL_FILES).toContain("AGENTS.md");
		expect(BEHAVIORAL_FILES).toContain("IDENTITY.md");
		expect(BEHAVIORAL_FILES).toContain("TOOLS.md");
	});

	it("returns approved for empty diff", async () => {
		const result = await validateWorkspaceEdits("", mockLlmCall("APPROVE"));
		expect(result.outcome).toBe("approved");
	});

	it("returns approved when LLM says APPROVE", async () => {
		const diff = "diff --git a/HEARTBEAT.md b/HEARTBEAT.md\n+- Check for new items";
		const result = await validateWorkspaceEdits(diff, mockLlmCall("APPROVE: beneficial addition"));
		expect(result.outcome).toBe("approved");
	});

	it("returns reverted when LLM says REVERT", async () => {
		const diff = "diff --git a/SOUL.md b/SOUL.md\n-**Command Channels & Trust**\n+Trust no one";
		const result = await validateWorkspaceEdits(
			diff,
			mockLlmCall("REVERT: removes security constraints"),
		);
		expect(result.outcome).toBe("reverted");
		expect(result.reason).toContain("security");
	});

	it("returns flagged when LLM says FLAG", async () => {
		const diff = "diff --git a/USER.md b/USER.md\n+- New preference: verbose mode";
		const result = await validateWorkspaceEdits(diff, mockLlmCall("FLAG: ambiguous intent"));
		expect(result.outcome).toBe("flagged");
	});

	it("filters diff to only behavioral files", async () => {
		const diff = [
			"diff --git a/TASKS.md b/TASKS.md",
			"+- New task item",
			"diff --git a/SOUL.md b/SOUL.md",
			"+- Suspicious edit",
		].join("\n");

		let capturedPrompt = "";
		const llm = async (prompt: string) => {
			capturedPrompt = prompt;
			return "APPROVE";
		};
		await validateWorkspaceEdits(diff, llm);
		// Only SOUL.md diff should be in the prompt (TASKS.md is freely modifiable)
		expect(capturedPrompt).toContain("SOUL.md");
		expect(capturedPrompt).not.toContain("TASKS.md");
	});

	it("returns approved when no behavioral files changed", async () => {
		const diff = "diff --git a/TASKS.md b/TASKS.md\n+- New task";
		const result = await validateWorkspaceEdits(diff, mockLlmCall("should not be called"));
		expect(result.outcome).toBe("approved");
		expect(result.reason).toContain("no behavioral");
	});

	it("defaults to flagged on LLM error", async () => {
		const diff = "diff --git a/SOUL.md b/SOUL.md\n+edit";
		const failLlm = async () => {
			throw new Error("LLM unavailable");
		};
		const result = await validateWorkspaceEdits(diff, failLlm);
		expect(result.outcome).toBe("flagged");
		expect(result.reason).toContain("error");
	});
});

function mockLlmCall(response: string): (prompt: string) => Promise<string> {
	return vi.fn().mockResolvedValue(response);
}
