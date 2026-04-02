/**
 * Google Docs Tools — Worker-side Google Docs API access.
 *
 * Read tool uses read-only OAuth scope (auto-approved).
 * Write tools (create, append, update) use full-scope OAuth (HITL-gated).
 * Content is plain text only (v1) — no markdown-to-Docs formatting.
 *
 * Tools: google_docs_read, google_docs_create, google_docs_append, google_docs_update
 */

import { z } from "zod";
import { validateEgressUrl } from "../security/network-policy";
import { refreshFullScopeToken, refreshReadOnlyToken } from "../services/google-oauth";
import type { Env } from "../types";
import type { ActionReceipt } from "./registry";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface TextRun {
	content?: string;
}

interface ParagraphElement {
	textRun?: TextRun;
}

interface Paragraph {
	elements?: ParagraphElement[];
}

interface StructuralElement {
	endIndex?: number;
	paragraph?: Paragraph;
}

interface GoogleDocsDocument {
	title?: string;
	body?: {
		content?: StructuralElement[];
	};
}

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

type GoogleReadEnv = Pick<
	Env,
	"GOOGLE_CLIENT_ID" | "GOOGLE_CLIENT_SECRET" | "GOOGLE_REFRESH_TOKEN_READONLY"
>;

type GoogleWriteEnv = Pick<
	Env,
	"GOOGLE_CLIENT_ID" | "GOOGLE_CLIENT_SECRET" | "GOOGLE_FULL_SCOPE_REFRESH_TOKEN"
>;

/**
 * Module-level OAuth token cache for read-only token. Google access tokens
 * last 1 hour; we cache within a single Worker isolate to avoid redundant
 * refreshes when the agent loop calls multiple Google tools in sequence.
 */
let cachedToken: { value: string; expiresAt: number } | null = null;

async function getReadToken(env: GoogleReadEnv): Promise<string> {
	if (cachedToken && Date.now() < cachedToken.expiresAt) {
		return cachedToken.value;
	}
	const result = await refreshReadOnlyToken({
		clientId: env.GOOGLE_CLIENT_ID,
		clientSecret: env.GOOGLE_CLIENT_SECRET,
		refreshToken: env.GOOGLE_REFRESH_TOKEN_READONLY,
	});
	// Cache with 5-minute safety margin
	cachedToken = {
		value: result.accessToken,
		expiresAt: Date.now() + (result.expiresIn - 300) * 1000,
	};
	return result.accessToken;
}

async function getWriteToken(env: GoogleWriteEnv): Promise<string> {
	const result = await refreshFullScopeToken({
		clientId: env.GOOGLE_CLIENT_ID,
		clientSecret: env.GOOGLE_CLIENT_SECRET,
		refreshToken: env.GOOGLE_FULL_SCOPE_REFRESH_TOKEN,
	});
	return result.accessToken;
}

/** Reset token cache — exposed for testing */
export function resetTokenCache(): void {
	cachedToken = null;
}

function parseDocumentId(input: string): string {
	const urlMatch = input.match(/\/document\/d\/([a-zA-Z0-9_-]+)/);
	if (urlMatch?.[1]) return urlMatch[1];
	if (/^[a-zA-Z0-9_-]+$/.test(input)) return input;
	throw new Error(`Invalid document ID or URL: ${input}`);
}

function docsToText(document: GoogleDocsDocument): string {
	const parts: string[] = [];
	for (const element of document.body?.content ?? []) {
		if (!element.paragraph) continue;
		for (const pe of element.paragraph.elements ?? []) {
			if (pe.textRun?.content) {
				parts.push(pe.textRun.content);
			}
		}
	}
	return parts.join("");
}

// ---------------------------------------------------------------------------
// google_docs_read — read a Google Doc as plain text
// ---------------------------------------------------------------------------

export const DocsReadSchema = z.object({
	documentId: z.string().min(1),
});

async function docsReadHandler(
	args: z.infer<typeof DocsReadSchema>,
	env: GoogleReadEnv,
): Promise<{ content: string }> {
	const input = DocsReadSchema.parse(args);
	const docId = parseDocumentId(input.documentId);
	const token = await getReadToken(env);

	const url = `https://docs.googleapis.com/v1/documents/${docId}`;
	// Invariant #8: SSRF guard even for hardcoded Google API URLs (defense-in-depth)
	validateEgressUrl(url);

	const res = await fetch(url, {
		headers: { Authorization: `Bearer ${token}` },
	});
	if (!res.ok) {
		let detail = "";
		try {
			const body = (await res.json()) as { error?: { message?: string } };
			if (body.error?.message) {
				detail = ` — ${body.error.message}`;
			}
		} catch {
			// Response body not JSON; proceed with status-only message
		}
		throw new Error(`Google Docs API error: ${res.status} ${res.statusText}${detail}`);
	}

	const doc = (await res.json()) as GoogleDocsDocument;
	const text = docsToText(doc);
	const title = doc.title ?? "Untitled";

	return { content: `Title: ${title}\n\n${text}` };
}

export const docsReadTool = {
	name: "google_docs_read",
	description: "Read a Google Doc as plain text (read-only)",
	inputSchema: DocsReadSchema,
	requiresHitl: false as const,
	credentialKey: "GOOGLE_REFRESH_TOKEN_READONLY",
	handler: docsReadHandler,
};

// ---------------------------------------------------------------------------
// google_docs_create — create a new Google Doc
// ---------------------------------------------------------------------------

export const DocsCreateSchema = z.object({
	title: z.string().min(1).max(256),
	content: z.string().max(500_000).optional(),
});

async function docsCreateHandler(
	args: z.infer<typeof DocsCreateSchema>,
	env: GoogleWriteEnv,
): Promise<{ content: string; receipt: ActionReceipt }> {
	const input = DocsCreateSchema.parse(args);
	const token = await getWriteToken(env);

	const createUrl = "https://docs.googleapis.com/v1/documents";
	validateEgressUrl(createUrl);

	const createRes = await fetch(createUrl, {
		method: "POST",
		headers: {
			Authorization: `Bearer ${token}`,
			"Content-Type": "application/json",
		},
		body: JSON.stringify({ title: input.title }),
	});

	if (!createRes.ok) {
		let detail = "";
		try {
			const body = (await createRes.json()) as { error?: { message?: string } };
			if (body.error?.message) {
				detail = ` — ${body.error.message}`;
			}
		} catch {
			// Response body not JSON
		}
		throw new Error(
			`Google Docs create failed: ${createRes.status} ${createRes.statusText}${detail}`,
		);
	}

	const doc = (await createRes.json()) as { documentId?: string; title?: string };
	const documentId = doc.documentId;

	if (input.content && documentId) {
		const batchUrl = `https://docs.googleapis.com/v1/documents/${documentId}:batchUpdate`;
		validateEgressUrl(batchUrl);

		const batchRes = await fetch(batchUrl, {
			method: "POST",
			headers: {
				Authorization: `Bearer ${token}`,
				"Content-Type": "application/json",
			},
			body: JSON.stringify({
				requests: [{ insertText: { location: { index: 1 }, text: input.content } }],
			}),
		});

		if (!batchRes.ok) {
			let detail = "";
			try {
				const body = (await batchRes.json()) as { error?: { message?: string } };
				if (body.error?.message) {
					detail = ` — ${body.error.message}`;
				}
			} catch {
				// Response body not JSON
			}
			throw new Error(
				`Google Docs batchUpdate failed: ${batchRes.status} ${batchRes.statusText}${detail}`,
			);
		}
	}

	const resourceUrl = documentId
		? `https://docs.google.com/document/d/${documentId}/edit`
		: undefined;
	const receipt: ActionReceipt = {
		action: "created",
		resourceId: documentId,
		resourceUrl,
		verified: true,
	};

	return {
		content: JSON.stringify({ documentId, title: doc.title }),
		receipt,
	};
}

export const docsCreateTool = {
	name: "google_docs_create",
	description: "Create a new Google Doc with optional initial content (requires approval)",
	inputSchema: DocsCreateSchema,
	requiresHitl: true as const,
	credentialKey: "GOOGLE_FULL_SCOPE_REFRESH_TOKEN",
	handler: docsCreateHandler,
};

// ---------------------------------------------------------------------------
// google_docs_append — append text to the end of a Google Doc
// ---------------------------------------------------------------------------

export const DocsAppendSchema = z.object({
	documentId: z.string().min(1),
	content: z.string().min(1).max(500_000),
});

async function docsAppendHandler(
	args: z.infer<typeof DocsAppendSchema>,
	env: GoogleWriteEnv,
): Promise<{ content: string; receipt: ActionReceipt }> {
	const input = DocsAppendSchema.parse(args);
	const docId = parseDocumentId(input.documentId);
	const token = await getWriteToken(env);

	// Get the document to find the end index
	const getUrl = `https://docs.googleapis.com/v1/documents/${docId}`;
	validateEgressUrl(getUrl);

	const getRes = await fetch(getUrl, {
		headers: { Authorization: `Bearer ${token}` },
	});
	if (!getRes.ok) {
		let detail = "";
		try {
			const body = (await getRes.json()) as { error?: { message?: string } };
			if (body.error?.message) {
				detail = ` — ${body.error.message}`;
			}
		} catch {
			// Response body not JSON
		}
		throw new Error(`Google Docs read failed: ${getRes.status} ${getRes.statusText}${detail}`);
	}

	const doc = (await getRes.json()) as GoogleDocsDocument;
	const elements = doc.body?.content ?? [];
	const lastElement = elements[elements.length - 1];
	const endIndex = lastElement?.endIndex ?? 1;

	// Insert at endIndex - 1, prepend newline
	const batchUrl = `https://docs.googleapis.com/v1/documents/${docId}:batchUpdate`;
	validateEgressUrl(batchUrl);

	const batchRes = await fetch(batchUrl, {
		method: "POST",
		headers: {
			Authorization: `Bearer ${token}`,
			"Content-Type": "application/json",
		},
		body: JSON.stringify({
			requests: [{ insertText: { location: { index: endIndex - 1 }, text: `\n${input.content}` } }],
		}),
	});

	if (!batchRes.ok) {
		let detail = "";
		try {
			const body = (await batchRes.json()) as { error?: { message?: string } };
			if (body.error?.message) {
				detail = ` — ${body.error.message}`;
			}
		} catch {
			// Response body not JSON
		}
		throw new Error(
			`Google Docs append failed: ${batchRes.status} ${batchRes.statusText}${detail}`,
		);
	}

	const resourceUrl = `https://docs.google.com/document/d/${docId}/edit`;
	const receipt: ActionReceipt = {
		action: "appended",
		resourceId: docId,
		resourceUrl,
		verified: true,
	};

	return {
		content: JSON.stringify({ documentId: docId, appended: true }),
		receipt,
	};
}

export const docsAppendTool = {
	name: "google_docs_append",
	description: "Append text to the end of a Google Doc (requires approval)",
	inputSchema: DocsAppendSchema,
	requiresHitl: true as const,
	credentialKey: "GOOGLE_FULL_SCOPE_REFRESH_TOKEN",
	handler: docsAppendHandler,
};

// ---------------------------------------------------------------------------
// google_docs_update — replace entire body of a Google Doc
// ---------------------------------------------------------------------------

export const DocsUpdateSchema = z.object({
	documentId: z.string().min(1),
	content: z.string().min(1).max(500_000),
});

async function docsUpdateHandler(
	args: z.infer<typeof DocsUpdateSchema>,
	env: GoogleWriteEnv,
): Promise<{ content: string; receipt: ActionReceipt }> {
	const input = DocsUpdateSchema.parse(args);
	const docId = parseDocumentId(input.documentId);
	const token = await getWriteToken(env);

	// Get the document to find the body range
	const getUrl = `https://docs.googleapis.com/v1/documents/${docId}`;
	validateEgressUrl(getUrl);

	const getRes = await fetch(getUrl, {
		headers: { Authorization: `Bearer ${token}` },
	});
	if (!getRes.ok) {
		let detail = "";
		try {
			const body = (await getRes.json()) as { error?: { message?: string } };
			if (body.error?.message) {
				detail = ` — ${body.error.message}`;
			}
		} catch {
			// Response body not JSON
		}
		throw new Error(`Google Docs read failed: ${getRes.status} ${getRes.statusText}${detail}`);
	}

	const doc = (await getRes.json()) as GoogleDocsDocument;
	const elements = doc.body?.content ?? [];
	const lastElement = elements[elements.length - 1];
	const endIndex = lastElement?.endIndex ?? 1;

	// Build batch requests: delete existing content (if any), then insert new
	const requests: unknown[] = [];

	if (endIndex > 2) {
		// Document has content — delete from index 1 to endIndex - 1
		requests.push({
			deleteContentRange: {
				range: { startIndex: 1, endIndex: endIndex - 1 },
			},
		});
	}

	requests.push({
		insertText: { location: { index: 1 }, text: input.content },
	});

	const batchUrl = `https://docs.googleapis.com/v1/documents/${docId}:batchUpdate`;
	validateEgressUrl(batchUrl);

	const batchRes = await fetch(batchUrl, {
		method: "POST",
		headers: {
			Authorization: `Bearer ${token}`,
			"Content-Type": "application/json",
		},
		body: JSON.stringify({ requests }),
	});

	if (!batchRes.ok) {
		let detail = "";
		try {
			const body = (await batchRes.json()) as { error?: { message?: string } };
			if (body.error?.message) {
				detail = ` — ${body.error.message}`;
			}
		} catch {
			// Response body not JSON
		}
		throw new Error(
			`Google Docs update failed: ${batchRes.status} ${batchRes.statusText}${detail}`,
		);
	}

	const resourceUrl = `https://docs.google.com/document/d/${docId}/edit`;
	const receipt: ActionReceipt = {
		action: "updated",
		resourceId: docId,
		resourceUrl,
		verified: true,
	};

	return {
		content: JSON.stringify({ documentId: docId, updated: true }),
		receipt,
	};
}

export const docsUpdateTool = {
	name: "google_docs_update",
	description: "Replace the entire body of a Google Doc with new content (requires approval)",
	inputSchema: DocsUpdateSchema,
	requiresHitl: true as const,
	credentialKey: "GOOGLE_FULL_SCOPE_REFRESH_TOKEN",
	handler: docsUpdateHandler,
};
