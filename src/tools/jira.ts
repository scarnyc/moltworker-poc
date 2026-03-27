import { z } from "zod";
import { validateEgressUrl } from "../security/network-policy";
import type { Env } from "../types";

const JIRA_ISSUE_KEY_REGEX = /^[A-Z][A-Z0-9]+-\d+$/;

interface JiraExtractedIssue {
	key: string;
	summary?: string;
	status?: string;
	assignee?: string;
	priority?: string;
	description?: string;
	created?: string;
	updated?: string;
}

/** Extract essential fields from a single Jira issue, truncating description. */
export function extractJiraIssue(
	issue: Record<string, unknown>,
	descLimit = 500,
): JiraExtractedIssue {
	const fields = (issue.fields ?? {}) as Record<string, unknown>;
	const result: JiraExtractedIssue = {
		key: issue.key as string,
	};

	if (fields.summary !== undefined && fields.summary !== null) {
		result.summary = fields.summary as string;
	}

	const status = fields.status as Record<string, unknown> | undefined | null;
	if (status?.name !== undefined && status?.name !== null) {
		result.status = status.name as string;
	}

	const assignee = fields.assignee as Record<string, unknown> | undefined | null;
	if (assignee?.displayName !== undefined && assignee?.displayName !== null) {
		result.assignee = assignee.displayName as string;
	}

	const priority = fields.priority as Record<string, unknown> | undefined | null;
	if (priority?.name !== undefined && priority?.name !== null) {
		result.priority = priority.name as string;
	}

	if (typeof fields.description === "string" && fields.description.length > 0) {
		result.description = fields.description.slice(0, descLimit);
	}

	if (fields.created !== undefined && fields.created !== null) {
		result.created = fields.created as string;
	}

	if (fields.updated !== undefined && fields.updated !== null) {
		result.updated = fields.updated as string;
	}

	return result;
}

/** Extract essential fields from Jira search response. */
export function extractJiraSearchResults(data: Record<string, unknown>): {
	issues: JiraExtractedIssue[];
	total: number;
} {
	const issues = Array.isArray(data.issues) ? data.issues : [];
	return {
		issues: issues.map((issue: Record<string, unknown>) => extractJiraIssue(issue, 200)),
		total: typeof data.total === "number" ? data.total : issues.length,
	};
}

export const SearchJiraSchema = z.object({
	jql: z.string().min(1, "JQL query is required"),
	maxResults: z.number().int().min(1).max(50).default(20),
});

export const GetJiraIssueSchema = z.object({
	key: z.string().regex(JIRA_ISSUE_KEY_REGEX, "Invalid Jira issue key format (e.g., PROJ-123)"),
});

export const CreateJiraIssueSchema = z.object({
	project: z.string().min(1, "Project key is required"),
	summary: z.string().min(1, "Summary is required"),
	issueType: z.string().default("Task"),
	description: z.string().optional(),
});

function jiraHeaders(
	env: Pick<Env, "ATLASSIAN_EMAIL" | "ATLASSIAN_API_TOKEN">,
): Record<string, string> {
	const encoded = btoa(`${env.ATLASSIAN_EMAIL}:${env.ATLASSIAN_API_TOKEN}`);
	return {
		Authorization: `Basic ${encoded}`,
		Accept: "application/json",
		"Content-Type": "application/json",
	};
}

function jiraBaseUrl(env: Pick<Env, "ATLASSIAN_DOMAIN">): string {
	const domain = env.ATLASSIAN_DOMAIN;
	if (!/^[a-zA-Z0-9-]+\.atlassian\.net$/.test(domain)) {
		throw new Error(`Invalid ATLASSIAN_DOMAIN: must match *.atlassian.net, got "${domain}"`);
	}
	return `https://${domain}/rest/api/3`;
}

async function safeJiraResponse(res: Response, operation: string): Promise<unknown> {
	if (!res.ok) {
		let detail = "";
		try {
			const body = await res.text();
			const parsed = JSON.parse(body);
			const messages = Array.isArray(parsed?.errorMessages)
				? parsed.errorMessages.filter((m: unknown) => typeof m === "string").join("; ")
				: "";
			const fieldErrors =
				parsed?.errors && typeof parsed.errors === "object" && !Array.isArray(parsed.errors)
					? Object.entries(parsed.errors as Record<string, unknown>)
							.map(([k, v]) => `${k}: ${v}`)
							.join("; ")
					: "";
			detail = [messages, fieldErrors].filter(Boolean).join(" | ");
		} catch {
			// Body wasn't JSON or couldn't be read — use status only
		}
		const suffix = detail ? `: ${detail}` : "";
		throw new Error(`${operation}: ${res.status} ${res.statusText}${suffix}`);
	}

	const text = await res.text();
	try {
		return JSON.parse(text);
	} catch {
		const preview = text.slice(0, 200);
		const truncated = text.length > 200 ? " [truncated]" : "";
		throw new Error(`${operation}: response was not valid JSON (${preview}${truncated})`);
	}
}

export async function searchJira(
	args: z.infer<typeof SearchJiraSchema>,
	env: Pick<Env, "ATLASSIAN_EMAIL" | "ATLASSIAN_API_TOKEN" | "ATLASSIAN_DOMAIN">,
): Promise<{ content: string }> {
	const input = SearchJiraSchema.parse(args);
	const url = `${jiraBaseUrl(env)}/search/jql?jql=${encodeURIComponent(input.jql)}&maxResults=${input.maxResults}`;
	validateEgressUrl(url);

	const res = await fetch(url, { headers: jiraHeaders(env) });
	const data = await safeJiraResponse(res, "Jira search failed");
	return { content: JSON.stringify(extractJiraSearchResults(data as Record<string, unknown>)) };
}

export async function getJiraIssue(
	args: z.infer<typeof GetJiraIssueSchema>,
	env: Pick<Env, "ATLASSIAN_EMAIL" | "ATLASSIAN_API_TOKEN" | "ATLASSIAN_DOMAIN">,
): Promise<{ content: string }> {
	const input = GetJiraIssueSchema.parse(args);
	const url = `${jiraBaseUrl(env)}/issue/${input.key}`;
	validateEgressUrl(url);

	const res = await fetch(url, { headers: jiraHeaders(env) });
	const data = await safeJiraResponse(res, "Jira fetch failed");
	return { content: JSON.stringify(extractJiraIssue(data as Record<string, unknown>)) };
}

async function createJiraIssueHandler(
	args: z.infer<typeof CreateJiraIssueSchema>,
	env: Pick<Env, "ATLASSIAN_EMAIL" | "ATLASSIAN_API_TOKEN" | "ATLASSIAN_DOMAIN">,
): Promise<{ content: string }> {
	const input = CreateJiraIssueSchema.parse(args);
	const url = `${jiraBaseUrl(env)}/issue`;
	validateEgressUrl(url);

	const body: Record<string, unknown> = {
		fields: {
			project: { key: input.project },
			summary: input.summary,
			issuetype: { name: input.issueType },
			...(input.description
				? {
						description: {
							type: "doc",
							version: 1,
							content: [
								{
									type: "paragraph",
									content: [{ type: "text", text: input.description }],
								},
							],
						},
					}
				: {}),
		},
	};

	const res = await fetch(url, {
		method: "POST",
		headers: jiraHeaders(env),
		body: JSON.stringify(body),
	});
	const data = await safeJiraResponse(res, "Jira create failed");
	return { content: JSON.stringify(data) };
}

export const createJiraIssue = {
	requiresHitl: true as const,
	handler: createJiraIssueHandler,
};

export const searchJiraTool = {
	name: "search_jira",
	description: "Search Jira issues using JQL",
	inputSchema: SearchJiraSchema,
	requiresHitl: false as const,
	credentialKey: "ATLASSIAN_API_TOKEN",
	handler: searchJira,
};

export const getJiraIssueTool = {
	name: "get_jira_issue",
	description: "Get a single Jira issue by key",
	inputSchema: GetJiraIssueSchema,
	requiresHitl: false as const,
	credentialKey: "ATLASSIAN_API_TOKEN",
	handler: getJiraIssue,
};

export const createJiraIssueTool = {
	name: "create_jira_issue",
	description: "Create a new Jira issue (requires approval)",
	inputSchema: CreateJiraIssueSchema,
	requiresHitl: true as const,
	credentialKey: "ATLASSIAN_API_TOKEN",
	handler: createJiraIssueHandler,
};
