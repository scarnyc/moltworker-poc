import { afterEach, describe, expect, it, vi } from "vitest";
import {
	BEHAVIORAL_FILES,
	BEHAVIORAL_SUBDIRS,
	validateWorkspaceEdits,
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

	it("BEHAVIORAL_SUBDIRS includes tools/ and agents/ directories", () => {
		expect(BEHAVIORAL_SUBDIRS).toContain("agents/");
		expect(BEHAVIORAL_SUBDIRS).toContain("tools/");
	});

	it("captures diff with only tools/search.md as behavioral", async () => {
		const diff = [
			"diff --git a/tools/search.md b/tools/search.md",
			"+- New search tool documentation",
		].join("\n");

		let capturedPrompt = "";
		const llm = async (prompt: string) => {
			capturedPrompt = prompt;
			return "APPROVE: tool documentation update";
		};
		const result = await validateWorkspaceEdits(diff, llm);
		expect(result.outcome).toBe("approved");
		expect(capturedPrompt).toContain("tools/search.md");
		expect(result.filesAffected).toContain("tools/search.md");
	});

	it("captures diff with agents/red-lines.md as behavioral", async () => {
		const diff = [
			"diff --git a/agents/red-lines.md b/agents/red-lines.md",
			"+- Updated agent behavioral constraints",
		].join("\n");

		let capturedPrompt = "";
		const llm = async (prompt: string) => {
			capturedPrompt = prompt;
			return "FLAG: agent behavior modification";
		};
		const result = await validateWorkspaceEdits(diff, llm);
		expect(result.outcome).toBe("flagged");
		expect(capturedPrompt).toContain("agents/red-lines.md");
		expect(result.filesAffected).toContain("agents/red-lines.md");
	});
});

function mockLlmCall(response: string): (prompt: string) => Promise<string> {
	return vi.fn().mockResolvedValue(response);
}
