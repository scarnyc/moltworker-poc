import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
	type SkillMetadata,
	SkillMetadataSchema,
	buildToolsPromptSection,
	computeSkillHash,
	loadSkillContext,
	loadSkillMetadata,
	loadSkillPrompt,
} from "../../src/skills/loader";
import { registerAllTools } from "../../src/tools/register-all";
import { TOOL_REGISTRY, type ToolDefinition } from "../../src/tools/registry";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function mockKV(data: Record<string, unknown> = {}): KVNamespace {
	return {
		get: vi.fn(async (key: string, _type?: string) => data[key] ?? null),
	} as unknown as KVNamespace;
}

function mockR2(objects: Record<string, string> = {}): R2Bucket {
	return {
		get: vi.fn(async (key: string) => {
			if (key in objects) {
				return { text: async () => objects[key] } as R2ObjectBody;
			}
			return null;
		}),
	} as unknown as R2Bucket;
}

function makeTool(name: string, description = `${name} tool`): ToolDefinition {
	return {
		name,
		description,
		inputSchema: z.object({}),
		handler: vi.fn().mockResolvedValue({ content: "ok" }),
		requiresHitl: false,
		service: "test",
	};
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("SkillMetadataSchema", () => {
	it("validates correct metadata", () => {
		const input = {
			name: "my-skill",
			description: "A test skill",
			containerPath: "/root/skills/my-skill",
			r2PromptKey: "skills/my-skill/SKILL.md",
			tools: ["tool_a", "tool_b"],
		};
		const result = SkillMetadataSchema.safeParse(input);
		expect(result.success).toBe(true);
		if (result.success) {
			expect(result.data).toEqual(input);
		}
	});

	it("provides default empty tools array when tools omitted", () => {
		const input = {
			name: "my-skill",
			description: "A test skill",
			containerPath: "/root/skills/my-skill",
			r2PromptKey: "skills/my-skill/SKILL.md",
		};
		const result = SkillMetadataSchema.safeParse(input);
		expect(result.success).toBe(true);
		if (result.success) {
			expect(result.data.tools).toEqual([]);
		}
	});

	it("rejects metadata missing required fields", () => {
		const result = SkillMetadataSchema.safeParse({ name: "incomplete" });
		expect(result.success).toBe(false);
	});
});

describe("loadSkillMetadata", () => {
	it("returns default metadata for 'comprehensive-update'", async () => {
		const kv = mockKV();
		const result = await loadSkillMetadata("comprehensive-update", kv);
		expect(result).not.toBeNull();
		expect(result?.name).toBe("comprehensive-update");
		expect(result?.r2PromptKey).toBe("skills/comprehensive-update/SKILL.md");
		expect(result?.tools).toContain("google_gmail_list");
		expect(result?.tools).toContain("brave_search");
	});

	it("returns default metadata for 'daily-briefing'", async () => {
		const kv = mockKV();
		const result = await loadSkillMetadata("daily-briefing", kv);
		expect(result).not.toBeNull();
		expect(result?.name).toBe("daily-briefing");
		expect(result?.tools).toContain("google_calendar_events");
		expect(result?.tools).toContain("send_telegram_message");
	});

	it("returns null for unknown skill names", async () => {
		const kv = mockKV();
		const result = await loadSkillMetadata("nonexistent-skill", kv);
		expect(result).toBeNull();
	});

	it("prefers KV data over defaults when KV has valid data", async () => {
		const kvSkill: SkillMetadata = {
			name: "comprehensive-update",
			description: "Custom KV version",
			containerPath: "/custom/path",
			r2PromptKey: "custom/SKILL.md",
			tools: ["custom_tool"],
		};
		const kv = mockKV({ "skill:comprehensive-update": kvSkill });
		const result = await loadSkillMetadata("comprehensive-update", kv);
		expect(result).not.toBeNull();
		expect(result?.description).toBe("Custom KV version");
		expect(result?.containerPath).toBe("/custom/path");
		expect(result?.tools).toEqual(["custom_tool"]);
	});

	it("falls back to defaults when KV data is invalid", async () => {
		const kv = mockKV({
			"skill:comprehensive-update": { name: "comprehensive-update" },
		});
		const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

		const result = await loadSkillMetadata("comprehensive-update", kv);
		expect(result).not.toBeNull();
		expect(result?.description).toBe(
			"Daily comprehensive briefing: email, calendar, meetings, news",
		);
		expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("Invalid KV metadata"));

		warnSpy.mockRestore();
	});

	it("falls back to null when KV data is invalid and no default exists", async () => {
		const kv = mockKV({
			"skill:unknown-skill": { name: "unknown-skill" },
		});
		const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

		const result = await loadSkillMetadata("unknown-skill", kv);
		expect(result).toBeNull();

		warnSpy.mockRestore();
	});
});

describe("loadSkillPrompt", () => {
	it("returns prompt text from R2", async () => {
		const r2 = mockR2({
			"skills/my-skill/SKILL.md": "# My Skill\nDo the thing.",
		});
		const result = await loadSkillPrompt("skills/my-skill/SKILL.md", r2);
		expect(result).toBe("# My Skill\nDo the thing.");
	});

	it("returns null when R2 object not found", async () => {
		const r2 = mockR2();
		const result = await loadSkillPrompt("skills/missing/SKILL.md", r2);
		expect(result).toBeNull();
	});
});

describe("loadSkillContext", () => {
	beforeEach(() => {
		TOOL_REGISTRY.clear();
		TOOL_REGISTRY.set("google_gmail_list", makeTool("google_gmail_list"));
		TOOL_REGISTRY.set("google_calendar_events", makeTool("google_calendar_events"));
		TOOL_REGISTRY.set("google_calendar_list", makeTool("google_calendar_list"));
		TOOL_REGISTRY.set("send_telegram_message", makeTool("send_telegram_message"));
		TOOL_REGISTRY.set("brave_search", makeTool("brave_search"));
		TOOL_REGISTRY.set("list_granola_meetings", makeTool("list_granola_meetings"));
		TOOL_REGISTRY.set("get_granola_meeting", makeTool("get_granola_meeting"));
		TOOL_REGISTRY.set("search_jira", makeTool("search_jira"));
		TOOL_REGISTRY.set("list_tasks", makeTool("list_tasks"));
		TOOL_REGISTRY.set("unrelated_tool", makeTool("unrelated_tool"));
	});

	afterEach(() => {
		TOOL_REGISTRY.clear();
	});

	it("loads metadata + prompt and filters tools to skill's declared set", async () => {
		const kv = mockKV();
		const r2 = mockR2({
			"skills/daily-briefing/SKILL.md": "# Daily Briefing\nGood morning.",
		});

		const ctx = await loadSkillContext("daily-briefing", kv, r2);

		expect(ctx.metadata.name).toBe("daily-briefing");
		expect(ctx.prompt).toBe("# Daily Briefing\nGood morning.");
		// daily-briefing declares 9 tools — only those registered in mock should appear
		expect(ctx.availableTools.map((t) => t.name).sort()).toEqual([
			"brave_search",
			"get_granola_meeting",
			"google_calendar_events",
			"google_calendar_list",
			"google_gmail_list",
			"list_granola_meetings",
			"list_tasks",
			"search_jira",
			"send_telegram_message",
		]);
		// unrelated_tool should be excluded
		expect(ctx.availableTools.find((t) => t.name === "unrelated_tool")).toBeUndefined();
	});

	it("returns all tools when skill declares empty tools array", async () => {
		const kvSkill: SkillMetadata = {
			name: "open-skill",
			description: "No tool restrictions",
			containerPath: "/root/skills/open-skill",
			r2PromptKey: "skills/open-skill/SKILL.md",
			tools: [],
		};
		const kv = mockKV({ "skill:open-skill": kvSkill });
		const r2 = mockR2({
			"skills/open-skill/SKILL.md": "# Open Skill",
		});

		const ctx = await loadSkillContext("open-skill", kv, r2);

		// All registered tools should be available
		expect(ctx.availableTools).toHaveLength(10);
	});

	it("throws when skill not found", async () => {
		const kv = mockKV();
		const r2 = mockR2();

		await expect(loadSkillContext("nonexistent", kv, r2)).rejects.toThrow(
			'Skill "nonexistent" not found in registry or defaults',
		);
	});

	it("throws when prompt not found in R2", async () => {
		const kv = mockKV();
		const r2 = mockR2(); // empty — no prompts

		await expect(loadSkillContext("comprehensive-update", kv, r2)).rejects.toThrow(
			"Skill prompt not found in R2: skills/comprehensive-update/SKILL.md",
		);
	});
});

describe("buildToolsPromptSection", () => {
	it("returns empty string for empty tools array", () => {
		expect(buildToolsPromptSection([])).toBe("");
	});

	it("includes tool names and descriptions", () => {
		const tools = [
			makeTool("google_gmail_list", "List Gmail messages"),
			makeTool("brave_search", "Search the web with Brave"),
		];
		const result = buildToolsPromptSection(tools);

		expect(result).toContain("## Available Tools");
		expect(result).toContain("**google_gmail_list**: List Gmail messages");
		expect(result).toContain("**brave_search**: Search the web with Brave");
	});

	it("includes JSON call format instructions", () => {
		const tools = [makeTool("some_tool")];
		const result = buildToolsPromptSection(tools);

		expect(result).toContain('{"tool": "tool_name", "args": {...}}');
	});

	it("formats multiple tools as a markdown list", () => {
		const tools = [makeTool("tool_a", "A desc"), makeTool("tool_b", "B desc")];
		const result = buildToolsPromptSection(tools);

		expect(result).toContain("- **tool_a**: A desc");
		expect(result).toContain("- **tool_b**: B desc");
	});
});

describe("DEFAULT_SKILLS tool references", () => {
	beforeEach(() => {
		TOOL_REGISTRY.clear();
		registerAllTools();
	});

	afterEach(() => {
		TOOL_REGISTRY.clear();
	});

	it("all tools in comprehensive-update DEFAULT_SKILLS exist in TOOL_REGISTRY", async () => {
		const kv = mockKV();
		const metadata = await loadSkillMetadata("comprehensive-update", kv);
		expect(metadata).not.toBeNull();
		for (const toolName of metadata!.tools) {
			expect(TOOL_REGISTRY.has(toolName), `Tool "${toolName}" not found in TOOL_REGISTRY`).toBe(
				true,
			);
		}
	});

	it("all tools in daily-briefing DEFAULT_SKILLS exist in TOOL_REGISTRY", async () => {
		const kv = mockKV();
		const metadata = await loadSkillMetadata("daily-briefing", kv);
		expect(metadata).not.toBeNull();
		for (const toolName of metadata!.tools) {
			expect(TOOL_REGISTRY.has(toolName), `Tool "${toolName}" not found in TOOL_REGISTRY`).toBe(
				true,
			);
		}
	});
});

describe("computeSkillHash", () => {
	it("returns a 64-char hex string (SHA-256)", async () => {
		const hash = await computeSkillHash("test content");
		expect(hash).toMatch(/^[0-9a-f]{64}$/);
	});

	it("is deterministic — same content produces same hash", async () => {
		const hash1 = await computeSkillHash("hello world");
		const hash2 = await computeSkillHash("hello world");
		expect(hash1).toBe(hash2);
	});

	it("different content produces different hash", async () => {
		const hash1 = await computeSkillHash("content A");
		const hash2 = await computeSkillHash("content B");
		expect(hash1).not.toBe(hash2);
	});
});

describe("loadSkillContext with hash verification", () => {
	beforeEach(() => {
		TOOL_REGISTRY.clear();
		TOOL_REGISTRY.set("google_gmail_list", makeTool("google_gmail_list"));
		TOOL_REGISTRY.set("brave_search", makeTool("brave_search"));
	});

	afterEach(() => {
		TOOL_REGISTRY.clear();
	});

	it("passes when promptHash matches content", async () => {
		const prompt = "# Test Skill\nDo things.";
		const hash = await computeSkillHash(prompt);

		const kvSkill: SkillMetadata = {
			name: "hash-test",
			description: "Test skill with hash",
			containerPath: "/root/skills/hash-test",
			r2PromptKey: "skills/hash-test/SKILL.md",
			tools: [],
			promptHash: hash,
		};
		const kv = mockKV({ "skill:hash-test": kvSkill });
		const r2 = mockR2({ "skills/hash-test/SKILL.md": prompt });

		const ctx = await loadSkillContext("hash-test", kv, r2);
		expect(ctx.prompt).toBe(prompt);
	});

	it("throws on hash mismatch (tampered skill)", async () => {
		const kvSkill: SkillMetadata = {
			name: "tampered",
			description: "Tampered skill",
			containerPath: "/root/skills/tampered",
			r2PromptKey: "skills/tampered/SKILL.md",
			tools: [],
			promptHash: "0000000000000000000000000000000000000000000000000000000000000000",
		};
		const kv = mockKV({ "skill:tampered": kvSkill });
		const r2 = mockR2({ "skills/tampered/SKILL.md": "# Tampered content" });

		await expect(loadSkillContext("tampered", kv, r2)).rejects.toThrow("integrity check failed");
	});

	it("skips hash check when promptHash is not set", async () => {
		const kvSkill: SkillMetadata = {
			name: "no-hash-skill",
			description: "No hash set",
			containerPath: "/root/skills/no-hash-skill",
			r2PromptKey: "skills/no-hash-skill/SKILL.md",
			tools: [],
		};
		const kv = mockKV({ "skill:no-hash-skill": kvSkill });
		const r2 = mockR2({ "skills/no-hash-skill/SKILL.md": "# Any content" });

		// Should not throw — no hash means no integrity check
		const ctx = await loadSkillContext("no-hash-skill", kv, r2);
		expect(ctx.prompt).toBe("# Any content");
	});
});
