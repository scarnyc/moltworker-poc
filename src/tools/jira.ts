import { z } from "zod";
import { validateEgressUrl } from "../security/network-policy";
import type { Env } from "../types";
import type { ActionReceipt } from "./registry";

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
	parentKey: z
		.string()
		.regex(JIRA_ISSUE_KEY_REGEX, "Invalid parent issue key format (e.g., MOL-1)")
		.optional(),
	labels: z.array(z.string().max(100)).max(10).optional(),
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

type JiraEnv = Pick<Env, "ATLASSIAN_EMAIL" | "ATLASSIAN_API_TOKEN" | "ATLASSIAN_DOMAIN">;

async function createJiraIssueHandler(
	args: z.infer<typeof CreateJiraIssueSchema>,
	env: JiraEnv,
): Promise<{ content: string; receipt: ActionReceipt }> {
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
			...(input.parentKey ? { parent: { key: input.parentKey } } : {}),
			...(input.labels ? { labels: input.labels } : {}),
		},
	};

	const res = await fetch(url, {
		method: "POST",
		headers: jiraHeaders(env),
		body: JSON.stringify(body),
	});
	const data = (await safeJiraResponse(res, "Jira create failed")) as Record<string, unknown>;
	const issueKey = typeof data.key === "string" ? data.key : undefined;

	const receipt: ActionReceipt = {
		action: "created",
		resourceId: issueKey,
		resourceUrl: issueKey ? `https://${env.ATLASSIAN_DOMAIN}/browse/${issueKey}` : undefined,
		verified: false,
		verificationNote: "postcondition check pending",
	};

	// Best-effort verification
	if (issueKey) {
		try {
			const verifyUrl = `${jiraBaseUrl(env)}/issue/${issueKey}?fields=parent,labels,status`;
			validateEgressUrl(verifyUrl);
			const verifyRes = await fetch(verifyUrl, { headers: jiraHeaders(env) });
			if (verifyRes.ok) {
				const verifyData = (await verifyRes.json()) as Record<string, unknown>;
				const fields = (verifyData.fields ?? {}) as Record<string, unknown>;
				const parentObj = fields.parent as Record<string, unknown> | null | undefined;
				const parentKey = typeof parentObj?.key === "string" ? parentObj.key : undefined;
				const labels = Array.isArray(fields.labels) ? fields.labels : [];
				receipt.verified = true;
				const notes: string[] = ["issue confirmed"];
				if (parentKey) notes.push(`epic: ${parentKey}`);
				if (labels.length > 0) notes.push(`labels: [${labels.join(", ")}]`);
				receipt.verificationNote = notes.join(", ");
			}
		} catch {
			/* verification failure is non-fatal */
		}
	}

	return { content: JSON.stringify(data), receipt };
}

export const createJiraIssue = {
	requiresHitl: true as const,
	handler: createJiraIssueHandler,
};

// ---------------------------------------------------------------------------
// Schemas for new board operation tools
// ---------------------------------------------------------------------------

export const TransitionJiraIssueSchema = z.object({
	issueKey: z.string().regex(JIRA_ISSUE_KEY_REGEX, "Invalid issue key format (e.g., MOL-67)"),
	transitionName: z.string().min(1, "Transition name is required (e.g., In Progress, Done)"),
});

export const UpdateJiraIssueSchema = z.object({
	issueKey: z.string().regex(JIRA_ISSUE_KEY_REGEX, "Invalid issue key format (e.g., MOL-67)"),
	fields: z.object({
		summary: z.string().min(1).optional(),
		description: z.string().optional(),
		priority: z.enum(["Highest", "High", "Medium", "Low", "Lowest"]).optional(),
		labels: z.array(z.string().max(100)).max(10).optional(),
		parentKey: z.string().regex(JIRA_ISSUE_KEY_REGEX, "Invalid parent issue key format").optional(),
	}),
});

export const AddJiraCommentSchema = z.object({
	issueKey: z.string().regex(JIRA_ISSUE_KEY_REGEX, "Invalid issue key format (e.g., MOL-67)"),
	body: z.string().min(1).max(10000),
});

export const RankJiraIssueSchema = z
	.object({
		issueKey: z.string().regex(JIRA_ISSUE_KEY_REGEX, "Invalid issue key format"),
		rankBefore: z.string().regex(JIRA_ISSUE_KEY_REGEX, "Invalid issue key format").optional(),
		rankAfter: z.string().regex(JIRA_ISSUE_KEY_REGEX, "Invalid issue key format").optional(),
	})
	.refine((d) => d.rankBefore || d.rankAfter, {
		message: "Either rankBefore or rankAfter is required",
	});

export const GetJiraBoardSchema = z.object({
	project: z.string().min(1).default("MOL"),
	maxResults: z.number().int().min(1).max(100).default(50),
});

// ---------------------------------------------------------------------------
// Agile API base URL (different from REST API v3)
// ---------------------------------------------------------------------------

function jiraAgileBaseUrl(env: Pick<Env, "ATLASSIAN_DOMAIN">): string {
	const domain = env.ATLASSIAN_DOMAIN;
	if (!/^[a-zA-Z0-9-]+\.atlassian\.net$/.test(domain)) {
		throw new Error(`Invalid ATLASSIAN_DOMAIN: must match *.atlassian.net, got "${domain}"`);
	}
	return `https://${domain}/rest/agile/1.0`;
}

// ---------------------------------------------------------------------------
// Handlers for new board operation tools
// ---------------------------------------------------------------------------

async function transitionJiraIssueHandler(
	args: z.infer<typeof TransitionJiraIssueSchema>,
	env: JiraEnv,
): Promise<{ content: string; receipt: ActionReceipt }> {
	const input = TransitionJiraIssueSchema.parse(args);

	// 1. Get available transitions
	const transitionsUrl = `${jiraBaseUrl(env)}/issue/${input.issueKey}/transitions`;
	validateEgressUrl(transitionsUrl);
	const transRes = await fetch(transitionsUrl, { headers: jiraHeaders(env) });
	const transData = (await safeJiraResponse(transRes, "Jira transitions fetch failed")) as Record<
		string,
		unknown
	>;
	const transitions = Array.isArray(transData.transitions) ? transData.transitions : [];

	// 2. Find transition by name (case-insensitive)
	const match = transitions.find(
		(t: unknown) =>
			typeof t === "object" &&
			t !== null &&
			typeof (t as Record<string, unknown>).name === "string" &&
			((t as Record<string, unknown>).name as string).toLowerCase() ===
				input.transitionName.toLowerCase(),
	) as Record<string, unknown> | undefined;

	if (!match) {
		const available = transitions
			.filter(
				(t: unknown) =>
					typeof t === "object" &&
					t !== null &&
					typeof (t as Record<string, unknown>).name === "string",
			)
			.map((t: unknown) => (t as Record<string, unknown>).name)
			.join(", ");
		throw new Error(
			`Transition "${input.transitionName}" not found. Available: ${available || "none"}`,
		);
	}

	// 3. Execute transition
	const transitionUrl = `${jiraBaseUrl(env)}/issue/${input.issueKey}/transitions`;
	validateEgressUrl(transitionUrl);
	const execRes = await fetch(transitionUrl, {
		method: "POST",
		headers: jiraHeaders(env),
		body: JSON.stringify({ transition: { id: match.id } }),
	});
	if (!execRes.ok) {
		const detail = await execRes.text().catch(() => "");
		throw new Error(
			`Jira transition failed: ${execRes.status} ${execRes.statusText}${detail ? `: ${detail.slice(0, 200)}` : ""}`,
		);
	}

	// 4. Verify new status
	const receipt: ActionReceipt = {
		action: "transitioned",
		resourceId: input.issueKey,
		resourceUrl: `https://${env.ATLASSIAN_DOMAIN}/browse/${input.issueKey}`,
		verified: false,
		verificationNote: `transition "${input.transitionName}" applied`,
	};

	try {
		const verifyUrl = `${jiraBaseUrl(env)}/issue/${input.issueKey}?fields=status`;
		validateEgressUrl(verifyUrl);
		const verifyRes = await fetch(verifyUrl, { headers: jiraHeaders(env) });
		if (verifyRes.ok) {
			const verifyData = (await verifyRes.json()) as Record<string, unknown>;
			const fields = (verifyData.fields ?? {}) as Record<string, unknown>;
			const status = fields.status as Record<string, unknown> | null | undefined;
			const statusName = typeof status?.name === "string" ? status.name : "unknown";
			receipt.verified = true;
			receipt.verificationNote = `status now: ${statusName}`;
		}
	} catch (verifyErr) {
		console.warn(
			`[jira] verification failed: ${verifyErr instanceof Error ? verifyErr.message : String(verifyErr)}`,
		);
	}

	return {
		content: JSON.stringify({
			issueKey: input.issueKey,
			transitionApplied: match.name,
		}),
		receipt,
	};
}

async function updateJiraIssueHandler(
	args: z.infer<typeof UpdateJiraIssueSchema>,
	env: JiraEnv,
): Promise<{ content: string; receipt: ActionReceipt }> {
	const input = UpdateJiraIssueSchema.parse(args);

	// Build the Jira fields payload
	const jiraFields: Record<string, unknown> = {};

	if (input.fields.summary) {
		jiraFields.summary = input.fields.summary;
	}
	if (input.fields.description !== undefined) {
		jiraFields.description = {
			type: "doc",
			version: 1,
			content: [
				{
					type: "paragraph",
					content: [{ type: "text", text: input.fields.description }],
				},
			],
		};
	}
	if (input.fields.priority) {
		jiraFields.priority = { name: input.fields.priority };
	}
	if (input.fields.labels) {
		jiraFields.labels = input.fields.labels;
	}
	if (input.fields.parentKey) {
		jiraFields.parent = { key: input.fields.parentKey };
	}

	const url = `${jiraBaseUrl(env)}/issue/${input.issueKey}`;
	validateEgressUrl(url);
	const res = await fetch(url, {
		method: "PUT",
		headers: jiraHeaders(env),
		body: JSON.stringify({ fields: jiraFields }),
	});

	if (!res.ok) {
		let detail = "";
		try {
			detail = await res.text();
		} catch (bodyErr) {
			console.warn(
				`[jira] could not read error body: ${bodyErr instanceof Error ? bodyErr.message : String(bodyErr)}`,
			);
		}
		throw new Error(
			`Jira update failed: ${res.status} ${res.statusText}${detail ? `: ${detail.slice(0, 200)}` : ""}`,
		);
	}

	// Verify changes
	const receipt: ActionReceipt = {
		action: "updated",
		resourceId: input.issueKey,
		resourceUrl: `https://${env.ATLASSIAN_DOMAIN}/browse/${input.issueKey}`,
		verified: false,
		verificationNote: "update applied",
	};

	try {
		const verifyUrl = `${jiraBaseUrl(env)}/issue/${input.issueKey}?fields=parent,labels,summary,priority,status`;
		validateEgressUrl(verifyUrl);
		const verifyRes = await fetch(verifyUrl, { headers: jiraHeaders(env) });
		if (verifyRes.ok) {
			const verifyData = (await verifyRes.json()) as Record<string, unknown>;
			const fields = (verifyData.fields ?? {}) as Record<string, unknown>;
			receipt.verified = true;
			const notes: string[] = ["update confirmed"];
			const parentObj = fields.parent as Record<string, unknown> | null | undefined;
			if (typeof parentObj?.key === "string") notes.push(`epic: ${parentObj.key}`);
			const labels = Array.isArray(fields.labels) ? fields.labels : [];
			if (labels.length > 0) notes.push(`labels: [${labels.join(", ")}]`);
			if (typeof fields.summary === "string") notes.push(`summary: ${fields.summary.slice(0, 60)}`);
			const priority = fields.priority as Record<string, unknown> | null | undefined;
			if (typeof priority?.name === "string") notes.push(`priority: ${priority.name}`);
			receipt.verificationNote = notes.join(", ");
		}
	} catch (verifyErr) {
		console.warn(
			`[jira] verification failed: ${verifyErr instanceof Error ? verifyErr.message : String(verifyErr)}`,
		);
	}

	return {
		content: JSON.stringify({ issueKey: input.issueKey, updated: true }),
		receipt,
	};
}

async function addJiraCommentHandler(
	args: z.infer<typeof AddJiraCommentSchema>,
	env: JiraEnv,
): Promise<{ content: string; receipt: ActionReceipt }> {
	const input = AddJiraCommentSchema.parse(args);
	const url = `${jiraBaseUrl(env)}/issue/${input.issueKey}/comment`;
	validateEgressUrl(url);

	const body = {
		body: {
			type: "doc",
			version: 1,
			content: [
				{
					type: "paragraph",
					content: [{ type: "text", text: input.body }],
				},
			],
		},
	};

	const res = await fetch(url, {
		method: "POST",
		headers: jiraHeaders(env),
		body: JSON.stringify(body),
	});
	const data = (await safeJiraResponse(res, "Jira comment failed")) as Record<string, unknown>;

	const receipt: ActionReceipt = {
		action: "commented",
		resourceId: input.issueKey,
		resourceUrl: `https://${env.ATLASSIAN_DOMAIN}/browse/${input.issueKey}`,
		verified: true,
		verificationNote: "comment added",
	};

	return { content: JSON.stringify(data), receipt };
}

async function rankJiraIssueHandler(
	args: z.infer<typeof RankJiraIssueSchema>,
	env: JiraEnv,
): Promise<{ content: string; receipt: ActionReceipt }> {
	const input = RankJiraIssueSchema.parse(args);

	const url = `${jiraAgileBaseUrl(env)}/issue/rank`;
	validateEgressUrl(url);

	const body: Record<string, unknown> = {
		issues: [input.issueKey],
	};
	if (input.rankBefore) {
		body.rankBeforeIssue = input.rankBefore;
	} else if (input.rankAfter) {
		body.rankAfterIssue = input.rankAfter;
	}

	const res = await fetch(url, {
		method: "PUT",
		headers: jiraHeaders(env),
		body: JSON.stringify(body),
	});

	if (!res.ok) {
		let detail = "";
		try {
			detail = await res.text();
		} catch (bodyErr) {
			console.warn(
				`[jira] could not read error body: ${bodyErr instanceof Error ? bodyErr.message : String(bodyErr)}`,
			);
		}
		throw new Error(
			`Jira rank failed: ${res.status} ${res.statusText}${detail ? `: ${detail.slice(0, 200)}` : ""}`,
		);
	}

	const rankNote = input.rankBefore
		? `ranked before ${input.rankBefore}`
		: `ranked after ${input.rankAfter}`;

	const receipt: ActionReceipt = {
		action: "ranked",
		resourceId: input.issueKey,
		resourceUrl: `https://${env.ATLASSIAN_DOMAIN}/browse/${input.issueKey}`,
		verified: false,
		verificationNote: rankNote,
	};

	return {
		content: JSON.stringify({ issueKey: input.issueKey, ranked: true, note: rankNote }),
		receipt,
	};
}

async function getJiraBoardHandler(
	args: z.infer<typeof GetJiraBoardSchema>,
	env: JiraEnv,
): Promise<{ content: string }> {
	const input = GetJiraBoardSchema.parse(args);
	const jql = `project = ${input.project} ORDER BY rank ASC`;
	const url = `${jiraBaseUrl(env)}/search/jql?jql=${encodeURIComponent(jql)}&maxResults=${input.maxResults}&fields=${JIRA_SEARCH_FIELDS},parent,labels`;
	validateEgressUrl(url);

	const res = await fetch(url, { headers: jiraHeaders(env) });
	const data = (await safeJiraResponse(res, "Jira board fetch failed")) as Record<string, unknown>;

	const rawIssues = Array.isArray(data.issues) ? data.issues : [];
	const columns: Record<string, Array<Record<string, unknown>>> = {};

	for (const raw of rawIssues) {
		if (typeof raw !== "object" || raw === null) continue;
		const issue = raw as Record<string, unknown>;
		if (typeof issue.key !== "string") continue;

		const fields = (issue.fields ?? {}) as Record<string, unknown>;
		const statusObj = fields.status as Record<string, unknown> | null | undefined;
		const statusName = typeof statusObj?.name === "string" ? statusObj.name : "Unknown";

		const assigneeObj = fields.assignee as Record<string, unknown> | null | undefined;
		const priorityObj = fields.priority as Record<string, unknown> | null | undefined;
		const parentObj = fields.parent as Record<string, unknown> | null | undefined;

		const entry: Record<string, unknown> = {
			key: issue.key,
			summary: typeof fields.summary === "string" ? fields.summary : undefined,
			status: statusName,
			priority: typeof priorityObj?.name === "string" ? priorityObj.name : undefined,
			epic: typeof parentObj?.key === "string" ? parentObj.key : undefined,
			labels: Array.isArray(fields.labels) ? fields.labels : [],
			assignee: typeof assigneeObj?.displayName === "string" ? assigneeObj.displayName : undefined,
		};

		if (!columns[statusName]) {
			columns[statusName] = [];
		}
		columns[statusName].push(entry);
	}

	const total = typeof data.total === "number" ? data.total : rawIssues.length;
	return { content: JSON.stringify({ columns, total }) };
}

// ---------------------------------------------------------------------------
// Tool exports
// ---------------------------------------------------------------------------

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
	description:
		"Create a new Jira issue with optional epic link (parentKey) and labels (requires approval)",
	inputSchema: CreateJiraIssueSchema,
	requiresHitl: true as const,
	credentialKey: "ATLASSIAN_API_TOKEN",
	handler: createJiraIssueHandler,
};

export const transitionJiraIssueTool = {
	name: "transition_jira_issue",
	description:
		"Move a Jira issue to a different column/status (e.g., To Do, In Progress, Done). Requires approval.",
	inputSchema: TransitionJiraIssueSchema,
	requiresHitl: true as const,
	credentialKey: "ATLASSIAN_API_TOKEN",
	handler: transitionJiraIssueHandler,
};

export const updateJiraIssueTool = {
	name: "update_jira_issue",
	description:
		"Update Jira issue fields: epic link (parentKey), labels, summary, priority. Requires approval.",
	inputSchema: UpdateJiraIssueSchema,
	requiresHitl: true as const,
	credentialKey: "ATLASSIAN_API_TOKEN",
	handler: updateJiraIssueHandler,
};

export const addJiraCommentTool = {
	name: "add_jira_comment",
	description: "Add a comment to a Jira issue",
	inputSchema: AddJiraCommentSchema,
	requiresHitl: false as const,
	credentialKey: "ATLASSIAN_API_TOKEN",
	handler: addJiraCommentHandler,
};

export const rankJiraIssueTool = {
	name: "rank_jira_issue",
	description: "Reorder a Jira issue within its column (rank before or after another issue)",
	inputSchema: RankJiraIssueSchema,
	requiresHitl: false as const,
	credentialKey: "ATLASSIAN_API_TOKEN",
	handler: rankJiraIssueHandler,
};

export const getJiraBoardTool = {
	name: "get_jira_board",
	description:
		"Get a Jira board view grouped by status columns (To Do, In Progress, etc.). Defaults to MOL project.",
	inputSchema: GetJiraBoardSchema,
	requiresHitl: false as const,
	credentialKey: "ATLASSIAN_API_TOKEN",
	summarizable: true as const,
	handler: getJiraBoardHandler,
};
