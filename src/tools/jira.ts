import { z } from "zod";
import { validateEgressUrl } from "../security/network-policy";
import type { Env } from "../types";

const JIRA_ISSUE_KEY_REGEX = /^[A-Z][A-Z0-9]+-\d+$/;

/** Fields requested from Jira API — must stay in sync with JiraExtractedIssue. */
const JIRA_SEARCH_FIELDS = "key,summary,status,assignee,priority,description,created,updated";

export interface JiraExtractedIssue {
	key: string;
	summary?: string;
	status?: string;
	assignee?: string;
	priority?: string;
	description?: string;
	created?: string;
	updated?: string;
}

/** Extract plain text from a Jira ADF (Atlassian Document Format) object. */
function extractAdfText(adf: Record<string, unknown>): string {
	const parts: string[] = [];
	const content = Array.isArray(adf.content) ? adf.content : [];
	for (const node of content) {
		if (typeof node !== "object" || node === null) continue;
		const n = node as Record<string, unknown>;
		if (typeof n.text === "string") {
			parts.push(n.text);
		} else if (Array.isArray(n.content)) {
			parts.push(extractAdfText(n as Record<string, unknown>));
		}
	}
	return parts.join(" ").trim();
}

/** Extract essential fields from a single Jira issue, truncating description. */
export function extractJiraIssue(
	issue: Record<string, unknown>,
	descLimit = 500,
): JiraExtractedIssue {
	if (typeof issue.key !== "string" || issue.key.length === 0) {
		throw new Error(`Jira issue missing required 'key' field`);
	}
	const fields = (issue.fields ?? {}) as Record<string, unknown>;
	const result: JiraExtractedIssue = {
		key: issue.key,
	};

	if (typeof fields.summary === "string") {
		result.summary = fields.summary;
	}

	const status = fields.status as Record<string, unknown> | undefined | null;
	if (typeof status?.name === "string") {
		result.status = status.name;
	}

	const assignee = fields.assignee as Record<string, unknown> | undefined | null;
	if (typeof assignee?.displayName === "string") {
		result.assignee = assignee.displayName;
	}

	const priority = fields.priority as Record<string, unknown> | undefined | null;
	if (typeof priority?.name === "string") {
		result.priority = priority.name;
	}

	if (typeof fields.description === "string" && fields.description.length > 0) {
		result.description = fields.description.slice(0, descLimit);
	} else if (typeof fields.description === "object" && fields.description !== null) {
		const adfText = extractAdfText(fields.description as Record<string, unknown>);
		if (adfText.length > 0) {
			result.description = adfText.slice(0, descLimit);
		}
	}

	if (typeof fields.created === "string") {
		result.created = fields.created;
	}

	if (typeof fields.updated === "string") {
		result.updated = fields.updated;
	}

	return result;
}

/** Extract essential fields from Jira search response. */
export function extractJiraSearchResults(data: Record<string, unknown>): {
	issues: JiraExtractedIssue[];
	total: number;
} {
	const rawIssues = Array.isArray(data.issues) ? data.issues : [];
	const issues = rawIssues
		.filter(
			(issue: unknown): issue is Record<string, unknown> =>
				typeof issue === "object" &&
				issue !== null &&
				typeof (issue as Record<string, unknown>).key === "string",
		)
		.map((issue) => extractJiraIssue(issue, 200));

	const droppedCount = rawIssues.length - issues.length;
	if (droppedCount > 0 && rawIssues.length > 0) {
		const sample = rawIssues.find(
			(i) =>
				typeof i !== "object" ||
				i === null ||
				typeof (i as Record<string, unknown>).key !== "string",
		);
		console.warn(
			`[jira] extractJiraSearchResults: dropped ${droppedCount}/${rawIssues.length} issues (missing/non-string 'key'). Sample: ${JSON.stringify(sample)?.slice(0, 200)}`,
		);
	}

	const total = typeof data.total === "number" ? data.total : issues.length;
	if (total > 0 && issues.length === 0 && rawIssues.length > 0) {
		console.warn(
			`[jira] extractJiraSearchResults: API returned total=${total} but 0 issues extracted — likely a response format mismatch`,
		);
	}

	return { issues, total };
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
	const url = `${jiraBaseUrl(env)}/search/jql?jql=${encodeURIComponent(input.jql)}&maxResults=${input.maxResults}&fields=${JIRA_SEARCH_FIELDS}`;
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
	const url = `${jiraBaseUrl(env)}/issue/${input.key}?fields=${JIRA_SEARCH_FIELDS}`;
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
	summarizable: true as const,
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
