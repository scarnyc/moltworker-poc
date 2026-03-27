import { z } from "zod";
import type { Env } from "../types";

const WorkspaceLsSchema = z.object({
	path: z
		.string()
		.regex(/^[a-zA-Z0-9_\-./]*$/, "Path contains invalid characters")
		.default(""),
});

async function workspaceLsHandler(
	args: unknown,
	env: Pick<Env, "R2_WORKSPACE">,
): Promise<{ content: string; isError?: boolean }> {
	const { path } = WorkspaceLsSchema.parse(args);

	// Reject path traversal
	if (path.includes("..")) {
		return { content: JSON.stringify({ error: "Path traversal not allowed" }), isError: true };
	}

	// Pre-flight: verify R2 binding is configured
	if (!env.R2_WORKSPACE) {
		console.error("[workspace_ls] R2_WORKSPACE binding is not configured");
		return {
			content: JSON.stringify({ error: "Workspace storage is not configured", path: path || "/" }),
			isError: true,
		};
	}

	// R2 workspace prefix: all objects under "workspace/" key prefix
	// (FUSE mount filters by moltworker-workspace:workspace/)
	const prefix = path ? `workspace/${path.replace(/^\/+/, "")}` : "workspace/";
	// Ensure prefix ends with / for directory listing
	const normalizedPrefix = prefix.endsWith("/") ? prefix : `${prefix}/`;

	let listed: R2Objects;
	try {
		listed = await env.R2_WORKSPACE.list({
			prefix: normalizedPrefix,
			delimiter: "/",
		});
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		console.error(`[workspace_ls] R2 list failed: prefix="${normalizedPrefix}" error="${message}"`);
		return {
			content: JSON.stringify({ error: "Failed to list workspace: storage service error", path: path || "/" }),
			isError: true,
		};
	}

	// Strip the workspace/ prefix from results for cleaner output
	const stripPrefix = (key: string) => key.replace(/^workspace\//, "");

	const files = listed.objects.map((obj) => ({
		name: stripPrefix(obj.key),
		size: obj.size,
		modified: obj.uploaded.toISOString(),
	}));

	const directories = (listed.delimitedPrefixes || []).map((p) => stripPrefix(p));

	return {
		content: JSON.stringify({
			path: path || "/",
			files: files.sort((a, b) => a.name.localeCompare(b.name)),
			directories: directories.sort(),
		}),
	};
}

export const workspaceLsTool = {
	name: "workspace_ls",
	description:
		"List files and directories in the workspace. Returns file names, sizes, and modification dates. Path is relative to workspace root.",
	inputSchema: WorkspaceLsSchema,
	requiresHitl: false as const,
	credentialKey: undefined,
	summarizable: true as const,
	handler: workspaceLsHandler,
};
