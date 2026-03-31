import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { TOOL_REGISTRY, mcpToolsList, registerTool } from "../../src/tools/registry";
import type { ToolDefinition } from "../../src/tools/registry";

describe("zodToJsonSchema — ZodEffects unwrapping", () => {
	// Save registry state and restore after tests
	let savedRegistry: Map<string, ToolDefinition>;

	beforeAll(() => {
		savedRegistry = new Map(TOOL_REGISTRY);
	});

	afterAll(() => {
		TOOL_REGISTRY.clear();
		for (const [k, v] of savedRegistry) {
			TOOL_REGISTRY.set(k, v);
		}
	});

	it("handles top-level .refine() — RankJiraIssueSchema pattern", () => {
		const schema = z
			.object({
				issueKey: z.string(),
				rankBefore: z.string().optional(),
				rankAfter: z.string().optional(),
			})
			.refine((d) => d.rankBefore || d.rankAfter, {
				message: "Either rankBefore or rankAfter is required",
			});

		registerTool({
			name: "__test_refined_tool",
			description: "test",
			inputSchema: schema,
			handler: async () => ({ content: "ok" }),
			requiresHitl: false,
			service: "test",
		});

		const tools = mcpToolsList();
		const tool = tools.tools.find((t) => t.name === "__test_refined_tool");
		if (!tool) throw new Error("Tool not found in registry");

		const jsonSchema = tool.inputSchema;
		expect(jsonSchema).toHaveProperty("type", "object");
		expect(jsonSchema).toHaveProperty("properties");

		const props = jsonSchema.properties as Record<string, unknown>;
		expect(props).toHaveProperty("issueKey");
		expect(props).toHaveProperty("rankBefore");
		expect(props).toHaveProperty("rankAfter");
		expect(jsonSchema).toHaveProperty("additionalProperties", false);

		// issueKey should be required (not optional)
		const required = jsonSchema.required as string[];
		expect(required).toContain("issueKey");
		expect(required).not.toContain("rankBefore"); // optional
		expect(required).not.toContain("rankAfter"); // optional

		// Cleanup
		TOOL_REGISTRY.delete("__test_refined_tool");
	});

	it("handles chained .refine().refine() — double refinement", () => {
		const schema = z
			.object({
				a: z.string(),
				b: z.number(),
			})
			.refine((d) => d.a.length > 0, { message: "a must be non-empty" })
			.refine((d) => d.b > 0, { message: "b must be positive" });

		registerTool({
			name: "__test_double_refined",
			description: "test",
			inputSchema: schema,
			handler: async () => ({ content: "ok" }),
			requiresHitl: false,
			service: "test",
		});

		const tools = mcpToolsList();
		const tool = tools.tools.find((t) => t.name === "__test_double_refined");
		if (!tool) throw new Error("Tool not found in registry");
		const jsonSchema = tool.inputSchema;

		expect(jsonSchema).toHaveProperty("type", "object");
		expect(jsonSchema).toHaveProperty("properties");
		const props = jsonSchema.properties as Record<string, unknown>;
		expect(props).toHaveProperty("a");
		expect(props).toHaveProperty("b");

		TOOL_REGISTRY.delete("__test_double_refined");
	});

	it("handles field-level .refine() — resolves underlying type", () => {
		const schema = z.object({
			calendarId: z
				.string()
				.default("primary")
				.refine((id) => !id.includes(".."), {
					message: "Invalid calendar ID",
				}),
			query: z.string(),
		});

		registerTool({
			name: "__test_field_refined",
			description: "test",
			inputSchema: schema,
			handler: async () => ({ content: "ok" }),
			requiresHitl: false,
			service: "test",
		});

		const tools = mcpToolsList();
		const tool = tools.tools.find((t) => t.name === "__test_field_refined");
		if (!tool) throw new Error("Tool not found in registry");
		const jsonSchema = tool.inputSchema;
		const props = jsonSchema.properties as Record<string, { type?: string }>;

		// calendarId is ZodDefault(ZodEffects(ZodString)) — should resolve to { type: "string" }
		expect(props.calendarId).toHaveProperty("type", "string");
		expect(props.query).toHaveProperty("type", "string");

		TOOL_REGISTRY.delete("__test_field_refined");
	});

	it("regression: plain ZodObject still works", () => {
		const schema = z.object({
			name: z.string(),
			count: z.number(),
			active: z.boolean().optional(),
		});

		registerTool({
			name: "__test_plain_object",
			description: "test",
			inputSchema: schema,
			handler: async () => ({ content: "ok" }),
			requiresHitl: false,
			service: "test",
		});

		const tools = mcpToolsList();
		const tool = tools.tools.find((t) => t.name === "__test_plain_object");
		if (!tool) throw new Error("Tool not found in registry");
		const jsonSchema = tool.inputSchema;

		expect(jsonSchema).toHaveProperty("type", "object");
		expect(jsonSchema).toHaveProperty("properties");
		expect(jsonSchema).toHaveProperty("additionalProperties", false);

		const props = jsonSchema.properties as Record<string, { type?: string }>;
		expect(props.name).toHaveProperty("type", "string");
		expect(props.count).toHaveProperty("type", "number");
		expect(props.active).toHaveProperty("type", "boolean");

		const required = jsonSchema.required as string[];
		expect(required).toContain("name");
		expect(required).toContain("count");
		expect(required).not.toContain("active");

		TOOL_REGISTRY.delete("__test_plain_object");
	});
});
