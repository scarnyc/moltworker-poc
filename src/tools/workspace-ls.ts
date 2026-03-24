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
): Promise<{ content: string }> {
	const { path } = WorkspaceLsSchema.parse(args);

	// Reject path traversal
	if (path.includes("..")) {
		return { content: JSON.stringify({ error: "Path traversal not allowed" }) };
	}

	// R2 workspace prefix: all objects under "workspace/" key prefix
	// (FUSE mount filters by moltworker-workspace:workspace/)
	const prefix = path ? `workspace/${path.replace(/^\/+/, "")}` : "workspace/";
	// Ensure prefix ends with / for directory listing
	const normalizedPrefix = prefix.endsWith("/") ? prefix : `${prefix}/`;

	const listed = await env.R2_WORKSPACE.list({
		prefix: normalizedPrefix,
		delimiter: "/",
	});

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
	handler: workspaceLsHandler,
};
