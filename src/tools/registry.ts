import { z } from "zod";

/** Zod schema for ActionReceipt — validated at serialization boundaries. */
export const ActionReceiptSchema = z.object({
	action: z.string().min(1),
	resourceId: z.string().min(1).optional(),
	resourceUrl: z.string().url().optional(),
	verified: z.boolean(),
	verificationNote: z.string().optional(),
});

/** Postcondition receipt — returned by write tools to confirm what was done. */
export type ActionReceipt = z.infer<typeof ActionReceiptSchema>;

export interface ToolResult {
	content: string;
	isError?: boolean;
	receipt?: ActionReceipt;
}

export interface ToolDefinition {
	name: string;
	description: string;
	inputSchema: z.ZodType;
	handler: (args: unknown, env: unknown) => Promise<ToolResult>;
	/** @deprecated Use toolPolicy in PolicyConfig instead. Kept for migration compatibility. */
	requiresHitl: boolean;
	service: string;
	credentialKey?: string; // Key in Env for credential injection
	summarizable?: boolean; // Opt-in for Worker-side result summarization (R9)
}

// Start with empty registry — tools are registered in Task 5
export const TOOL_REGISTRY = new Map<string, ToolDefinition>();

export function registerTool(tool: ToolDefinition): void {
	TOOL_REGISTRY.set(tool.name, tool);
}

export function getTool(name: string): ToolDefinition | undefined {
	return TOOL_REGISTRY.get(name);
}

export function listTools(): ToolDefinition[] {
	return Array.from(TOOL_REGISTRY.values());
}

/** @deprecated Use evaluateToolPolicy() from security/tool-policy.ts instead. */
export function isToolSensitive(name: string): boolean {
	const tool = TOOL_REGISTRY.get(name);
	return tool?.requiresHitl ?? false;
}

/**
 * MCP tools/list response shape.
 * Returns tool definitions in MCP protocol format.
 */
export function mcpToolsList(): {
	tools: Array<{
		name: string;
		description: string;
		inputSchema: Record<string, unknown>;
	}>;
} {
	return {
		tools: listTools().map((t) => ({
			name: t.name,
			description: t.description,
			inputSchema: zodToJsonSchema(t.inputSchema),
		})),
	};
}

/** Convert Zod schema to JSON Schema (minimal implementation for ZodObject) */
function zodToJsonSchema(schema: z.ZodType): Record<string, unknown> {
	// Unwrap ZodEffects (produced by .refine(), .transform(), .preprocess())
	// to access the underlying ZodObject. Loop handles chained refinements.
	let unwrapped = schema;
	let def = (
		unwrapped as unknown as {
			_def?: { typeName?: string; schema?: z.ZodType; shape?: () => Record<string, unknown> };
		}
	)._def;
	const MAX_UNWRAP_DEPTH = 10;
	let depth = 0;
	while (def?.typeName === "ZodEffects" && def.schema && depth < MAX_UNWRAP_DEPTH) {
		unwrapped = def.schema;
		def = (
			unwrapped as unknown as {
				_def?: {
					typeName?: string;
					schema?: z.ZodType;
					shape?: () => Record<string, unknown>;
				};
			}
		)._def;
		depth++;
	}
	if (depth >= MAX_UNWRAP_DEPTH) {
		console.warn(`[zodToJsonSchema] Exceeded max ZodEffects unwrap depth (${MAX_UNWRAP_DEPTH})`);
	}

	if (!def) return { type: "object" };

	if (def.typeName === "ZodObject" && typeof def.shape === "function") {
		const shape = def.shape() as Record<string, z.ZodType>;
		const properties: Record<string, unknown> = {};
		const required: string[] = [];

		for (const [key, fieldSchema] of Object.entries(shape)) {
			properties[key] = zodFieldToJsonSchema(fieldSchema);
			const fieldDef = (fieldSchema as unknown as { _def?: { typeName?: string } })._def;
			if (fieldDef?.typeName !== "ZodOptional" && fieldDef?.typeName !== "ZodDefault") {
				required.push(key);
			}
		}

		return {
			type: "object",
			properties,
			...(required.length > 0 ? { required } : {}),
			additionalProperties: false,
		};
	}

	return { type: "object" };
}

/** Convert a single Zod field to its JSON Schema representation */
function zodFieldToJsonSchema(schema: z.ZodType): Record<string, unknown> {
	const def = (
		schema as unknown as {
			_def?: { typeName?: string; innerType?: z.ZodType; checks?: Array<{ kind: string }> };
		}
	)._def;
	if (!def) return {};

	switch (def.typeName) {
		case "ZodString": {
			const checks = def.checks ?? [];
			const result: Record<string, unknown> = { type: "string" };
			for (const check of checks) {
				if (check.kind === "url") result.format = "uri";
				if (check.kind === "email") result.format = "email";
			}
			return result;
		}
		case "ZodNumber":
			return { type: "number" };
		case "ZodBoolean":
			return { type: "boolean" };
		case "ZodArray": {
			const innerDef = (schema as unknown as { _def?: { type?: z.ZodType } })._def;
			return {
				type: "array",
				items: innerDef?.type ? zodFieldToJsonSchema(innerDef.type) : {},
			};
		}
		case "ZodOptional": {
			return def.innerType ? zodFieldToJsonSchema(def.innerType) : {};
		}
		case "ZodDefault": {
			return def.innerType ? zodFieldToJsonSchema(def.innerType) : {};
		}
		case "ZodObject":
			return zodToJsonSchema(schema);
		case "ZodEffects": {
			// Unwrap refinement/transform to reach the underlying type
			const inner = (schema as unknown as { _def?: { schema?: z.ZodType } })._def?.schema;
			if (!inner) {
				console.warn(
					"[zodFieldToJsonSchema] ZodEffects field has no inner schema — returning empty type",
				);
			}
			return inner ? zodFieldToJsonSchema(inner) : {};
		}
		default:
			return {};
	}
}
