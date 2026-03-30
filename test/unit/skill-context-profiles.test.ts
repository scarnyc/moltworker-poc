import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
	type SkillMetadata,
	SkillMetadataSchema,
	loadSkillContext,
	loadSkillMetadata,
} from "../../src/skills/loader";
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
// Tests — Skill-scoped context profiles
// ---------------------------------------------------------------------------

describe("skill-scoped context profiles", () => {
	describe("DEFAULT_SKILLS contextDocs", () => {
		it("comprehensive-update has no contextDocs (undefined = all docs loaded)", async () => {
			const kv = mockKV();
			const metadata = await loadSkillMetadata("comprehensive-update", kv);
			expect(metadata).not.toBeNull();
			expect(metadata?.contextDocs).toBeUndefined();
		});

		it("daily-briefing has explicit contextDocs array", async () => {
			const kv = mockKV();
			const metadata = await loadSkillMetadata("daily-briefing", kv);
			expect(metadata).not.toBeNull();
			expect(metadata?.contextDocs).toBeDefined();
			expect(Array.isArray(metadata?.contextDocs)).toBe(true);
			expect(metadata?.contextDocs).toEqual([
				"SOUL.md",
				"USER.md",
				"IDENTITY.md",
				"tools/google.md",
				"tools/comms.md",
				"agents/workflows.md",
			]);
		});

		it("daily-briefing contextDocs values are all non-empty strings", async () => {
			const kv = mockKV();
			const metadata = await loadSkillMetadata("daily-briefing", kv);
			expect(metadata).not.toBeNull();
			for (const doc of metadata?.contextDocs ?? []) {
				expect(typeof doc).toBe("string");
				expect(doc.length).toBeGreaterThan(0);
			}
		});
	});

	describe("SkillMetadataSchema contextDocs validation", () => {
		it("accepts metadata with contextDocs array", () => {
			const input = {
				name: "test-skill",
				description: "A test skill",
				containerPath: "/root/skills/test",
				r2PromptKey: "skills/test/SKILL.md",
				tools: ["tool_a"],
				contextDocs: ["SOUL.md", "tools/comms.md"],
			};
			const result = SkillMetadataSchema.safeParse(input);
			expect(result.success).toBe(true);
			if (result.success) {
				expect(result.data.contextDocs).toEqual(["SOUL.md", "tools/comms.md"]);
			}
		});

		it("accepts metadata without contextDocs (backward compat)", () => {
			const input = {
				name: "test-skill",
				description: "A test skill",
				containerPath: "/root/skills/test",
				r2PromptKey: "skills/test/SKILL.md",
				tools: [],
			};
			const result = SkillMetadataSchema.safeParse(input);
			expect(result.success).toBe(true);
			if (result.success) {
				expect(result.data.contextDocs).toBeUndefined();
			}
		});

		it("rejects contextDocs with empty string values", () => {
			const input = {
				name: "test-skill",
				description: "A test skill",
				containerPath: "/root/skills/test",
				r2PromptKey: "skills/test/SKILL.md",
				tools: [],
				contextDocs: ["SOUL.md", ""],
			};
			const result = SkillMetadataSchema.safeParse(input);
			expect(result.success).toBe(false);
		});

		it("accepts empty contextDocs array", () => {
			const input = {
				name: "test-skill",
				description: "A test skill",
				containerPath: "/root/skills/test",
				r2PromptKey: "skills/test/SKILL.md",
				tools: [],
				contextDocs: [],
			};
			const result = SkillMetadataSchema.safeParse(input);
			expect(result.success).toBe(true);
			if (result.success) {
				expect(result.data.contextDocs).toEqual([]);
			}
		});
	});

	describe("SkillContext includes contextDocs from metadata", () => {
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
			TOOL_REGISTRY.set("get_jira_board", makeTool("get_jira_board"));
		});

		afterEach(() => {
			TOOL_REGISTRY.clear();
		});

		it("includes contextDocs in SkillContext when metadata has them", async () => {
			const kv = mockKV();
			const r2 = mockR2({
				"skills/daily-briefing/SKILL.md": "# Daily Briefing",
			});

			const ctx = await loadSkillContext("daily-briefing", kv, r2);
			expect(ctx.contextDocs).toBeDefined();
			expect(ctx.contextDocs).toEqual([
				"SOUL.md",
				"USER.md",
				"IDENTITY.md",
				"tools/google.md",
				"tools/comms.md",
				"agents/workflows.md",
			]);
		});

		it("omits contextDocs from SkillContext when metadata does not set it", async () => {
			const kv = mockKV();
			const r2 = mockR2({
				"skills/comprehensive-update/SKILL.md": "# Comprehensive Update",
			});

			const ctx = await loadSkillContext("comprehensive-update", kv, r2);
			expect(ctx.contextDocs).toBeUndefined();
		});

		it("passes through contextDocs from KV-sourced metadata", async () => {
			const kvSkill: SkillMetadata = {
				name: "custom-skill",
				description: "Custom skill with context docs",
				containerPath: "/root/skills/custom",
				r2PromptKey: "skills/custom/SKILL.md",
				tools: [],
				contextDocs: ["SOUL.md", "tools/jira.md"],
			};
			const kv = mockKV({ "skill:custom-skill": kvSkill });
			const r2 = mockR2({ "skills/custom/SKILL.md": "# Custom Skill" });

			const ctx = await loadSkillContext("custom-skill", kv, r2);
			expect(ctx.contextDocs).toEqual(["SOUL.md", "tools/jira.md"]);
		});

		it("omits contextDocs for KV skill without contextDocs", async () => {
			const kvSkill: SkillMetadata = {
				name: "no-docs-skill",
				description: "No context docs",
				containerPath: "/root/skills/no-docs",
				r2PromptKey: "skills/no-docs/SKILL.md",
				tools: [],
			};
			const kv = mockKV({ "skill:no-docs-skill": kvSkill });
			const r2 = mockR2({ "skills/no-docs/SKILL.md": "# No Docs" });

			const ctx = await loadSkillContext("no-docs-skill", kv, r2);
			expect(ctx.contextDocs).toBeUndefined();
		});
	});
});
