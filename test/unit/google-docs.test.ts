import { beforeEach, describe, expect, it, vi } from "vitest";
import {
	DocsAppendSchema,
	DocsCreateSchema,
	DocsReadSchema,
	DocsUpdateSchema,
	docsAppendTool,
	docsCreateTool,
	docsReadTool,
	docsUpdateTool,
} from "../../src/tools/google-docs";
import { resetTokenCache } from "../../src/tools/google-read";

const mockFetch = vi.fn();
vi.stubGlobal("fetch", mockFetch);

const readEnv = {
	GOOGLE_CLIENT_ID: "client-id",
	GOOGLE_CLIENT_SECRET: "client-secret",
	GOOGLE_REFRESH_TOKEN_READONLY: "refresh-token-readonly",
};

const writeEnv = {
	GOOGLE_CLIENT_ID: "client-id",
	GOOGLE_CLIENT_SECRET: "client-secret",
	GOOGLE_FULL_SCOPE_REFRESH_TOKEN: "refresh-token-full",
};

/** Enqueue a successful OAuth token refresh response (read-only). */
function mockReadTokenRefresh(): void {
	mockFetch.mockResolvedValueOnce({
		ok: true,
		json: async () => ({
			access_token: "ya29.read-token",
			expires_in: 3600,
			token_type: "Bearer",
		}),
	});
}

/** Enqueue a successful OAuth token refresh response (full-scope). */
function mockWriteTokenRefresh(): void {
	mockFetch.mockResolvedValueOnce({
		ok: true,
		json: async () => ({
			access_token: "ya29.write-token",
			expires_in: 3600,
			token_type: "Bearer",
		}),
	});
}

// ---------------------------------------------------------------------------
// Tool metadata
// ---------------------------------------------------------------------------

describe("Google Docs Tools — metadata", () => {
	it("docsReadTool has requiresHitl: false (read-only)", () => {
		expect(docsReadTool.requiresHitl).toBe(false);
	});

	it("docsCreateTool has requiresHitl: true", () => {
		expect(docsCreateTool.requiresHitl).toBe(true);
	});

	it("docsAppendTool has requiresHitl: true", () => {
		expect(docsAppendTool.requiresHitl).toBe(true);
	});

	it("docsUpdateTool has requiresHitl: true", () => {
		expect(docsUpdateTool.requiresHitl).toBe(true);
	});

	it("tools have correct names", () => {
		expect(docsReadTool.name).toBe("google_docs_read");
		expect(docsCreateTool.name).toBe("google_docs_create");
		expect(docsAppendTool.name).toBe("google_docs_append");
		expect(docsUpdateTool.name).toBe("google_docs_update");
	});

	it("read tool has read-only credentialKey", () => {
		expect(docsReadTool.credentialKey).toBe("GOOGLE_REFRESH_TOKEN_READONLY");
	});

	it("write tools have full-scope credentialKey", () => {
		expect(docsCreateTool.credentialKey).toBe("GOOGLE_FULL_SCOPE_REFRESH_TOKEN");
		expect(docsAppendTool.credentialKey).toBe("GOOGLE_FULL_SCOPE_REFRESH_TOKEN");
		expect(docsUpdateTool.credentialKey).toBe("GOOGLE_FULL_SCOPE_REFRESH_TOKEN");
	});
});

// ---------------------------------------------------------------------------
// Zod schema validation
// ---------------------------------------------------------------------------

describe("Zod schemas", () => {
	describe("DocsReadSchema", () => {
		it("accepts a non-empty documentId", () => {
			const result = DocsReadSchema.parse({ documentId: "1abc123" });
			expect(result.documentId).toBe("1abc123");
		});

		it("rejects empty documentId", () => {
			expect(() => DocsReadSchema.parse({ documentId: "" })).toThrow();
		});

		it("rejects missing documentId", () => {
			expect(() => DocsReadSchema.parse({})).toThrow();
		});
	});

	describe("DocsCreateSchema", () => {
		it("accepts title only", () => {
			const result = DocsCreateSchema.parse({ title: "My Doc" });
			expect(result.title).toBe("My Doc");
			expect(result.content).toBeUndefined();
		});

		it("accepts title with content", () => {
			const result = DocsCreateSchema.parse({ title: "Doc", content: "Hello" });
			expect(result.content).toBe("Hello");
		});

		it("rejects empty title", () => {
			expect(() => DocsCreateSchema.parse({ title: "" })).toThrow();
		});

		it("rejects title longer than 256 characters", () => {
			expect(() => DocsCreateSchema.parse({ title: "x".repeat(257) })).toThrow();
		});

		it("rejects content longer than 500K characters", () => {
			expect(() =>
				DocsCreateSchema.parse({ title: "Doc", content: "x".repeat(500_001) }),
			).toThrow();
		});
	});

	describe("DocsAppendSchema", () => {
		it("accepts documentId and content", () => {
			const result = DocsAppendSchema.parse({ documentId: "abc", content: "text" });
			expect(result.documentId).toBe("abc");
			expect(result.content).toBe("text");
		});

		it("rejects empty content", () => {
			expect(() => DocsAppendSchema.parse({ documentId: "abc", content: "" })).toThrow();
		});

		it("rejects missing documentId", () => {
			expect(() => DocsAppendSchema.parse({ content: "text" })).toThrow();
		});
	});

	describe("DocsUpdateSchema", () => {
		it("accepts documentId and content", () => {
			const result = DocsUpdateSchema.parse({ documentId: "abc", content: "new text" });
			expect(result.documentId).toBe("abc");
			expect(result.content).toBe("new text");
		});

		it("rejects empty content", () => {
			expect(() => DocsUpdateSchema.parse({ documentId: "abc", content: "" })).toThrow();
		});
	});
});

// ---------------------------------------------------------------------------
// parseDocumentId (tested indirectly via docsReadTool.handler)
// ---------------------------------------------------------------------------

describe("parseDocumentId (via docsReadTool.handler)", () => {
	beforeEach(() => {
		mockFetch.mockReset();
		resetTokenCache();
	});

	it("extracts ID from full Google Docs URL", async () => {
		mockReadTokenRefresh();
		mockFetch.mockResolvedValueOnce({
			ok: true,
			json: async () => ({ title: "Test", body: { content: [] } }),
		});

		await docsReadTool.handler(
			{ documentId: "https://docs.google.com/document/d/1abc123/edit" },
			readEnv,
		);

		const apiUrl = mockFetch.mock.calls[1]?.[0] as string;
		expect(apiUrl).toBe("https://docs.googleapis.com/v1/documents/1abc123");
	});

	it("extracts ID from URL with query params", async () => {
		mockReadTokenRefresh();
		mockFetch.mockResolvedValueOnce({
			ok: true,
			json: async () => ({ title: "Test", body: { content: [] } }),
		});

		await docsReadTool.handler(
			{ documentId: "https://docs.google.com/document/d/1abc123/edit?usp=sharing" },
			readEnv,
		);

		const apiUrl = mockFetch.mock.calls[1]?.[0] as string;
		expect(apiUrl).toBe("https://docs.googleapis.com/v1/documents/1abc123");
	});

	it("uses bare ID directly", async () => {
		mockReadTokenRefresh();
		mockFetch.mockResolvedValueOnce({
			ok: true,
			json: async () => ({ title: "Test", body: { content: [] } }),
		});

		await docsReadTool.handler({ documentId: "1abc123" }, readEnv);

		const apiUrl = mockFetch.mock.calls[1]?.[0] as string;
		expect(apiUrl).toBe("https://docs.googleapis.com/v1/documents/1abc123");
	});

	it("handles ID with hyphens and underscores", async () => {
		mockReadTokenRefresh();
		mockFetch.mockResolvedValueOnce({
			ok: true,
			json: async () => ({ title: "Test", body: { content: [] } }),
		});

		await docsReadTool.handler({ documentId: "abc-def_123" }, readEnv);

		const apiUrl = mockFetch.mock.calls[1]?.[0] as string;
		expect(apiUrl).toBe("https://docs.googleapis.com/v1/documents/abc-def_123");
	});

	it("throws on invalid input with spaces", async () => {
		await expect(docsReadTool.handler({ documentId: "invalid doc id" }, readEnv)).rejects.toThrow(
			"Must be a Google Docs URL or document ID",
		);
	});

	it("throws on invalid input with special characters", async () => {
		await expect(docsReadTool.handler({ documentId: "doc@#$%!" }, readEnv)).rejects.toThrow(
			"Must be a Google Docs URL or document ID",
		);
	});
});

// ---------------------------------------------------------------------------
// docsToText (tested indirectly via docsReadTool.handler)
// ---------------------------------------------------------------------------

describe("docsToText (via docsReadTool.handler)", () => {
	beforeEach(() => {
		mockFetch.mockReset();
		resetTokenCache();
	});

	it("handles empty doc body", async () => {
		mockReadTokenRefresh();
		mockFetch.mockResolvedValueOnce({
			ok: true,
			json: async () => ({
				title: "Empty",
				body: {
					content: [{ paragraph: { elements: [{ textRun: { content: "\n" } }] } }],
				},
			}),
		});

		const result = await docsReadTool.handler({ documentId: "doc1" }, readEnv);
		expect(result.content).toBe("Title: Empty\n\n\n");
	});

	it("extracts single paragraph text", async () => {
		mockReadTokenRefresh();
		mockFetch.mockResolvedValueOnce({
			ok: true,
			json: async () => ({
				title: "Single",
				body: {
					content: [{ paragraph: { elements: [{ textRun: { content: "Hello\n" } }] } }],
				},
			}),
		});

		const result = await docsReadTool.handler({ documentId: "doc1" }, readEnv);
		expect(result.content).toBe("Title: Single\n\nHello\n");
	});

	it("extracts multiple paragraphs and joins text", async () => {
		mockReadTokenRefresh();
		mockFetch.mockResolvedValueOnce({
			ok: true,
			json: async () => ({
				title: "Multi",
				body: {
					content: [
						{ paragraph: { elements: [{ textRun: { content: "First\n" } }] } },
						{ paragraph: { elements: [{ textRun: { content: "Second\n" } }] } },
					],
				},
			}),
		});

		const result = await docsReadTool.handler({ documentId: "doc1" }, readEnv);
		expect(result.content).toBe("Title: Multi\n\nFirst\nSecond\n");
	});

	it("skips non-paragraph elements like sectionBreak", async () => {
		mockReadTokenRefresh();
		mockFetch.mockResolvedValueOnce({
			ok: true,
			json: async () => ({
				title: "Mixed",
				body: {
					content: [
						{ paragraph: { elements: [{ textRun: { content: "Paragraph\n" } }] } },
						{ sectionBreak: {} },
						{ paragraph: { elements: [{ textRun: { content: "After break\n" } }] } },
					],
				},
			}),
		});

		const result = await docsReadTool.handler({ documentId: "doc1" }, readEnv);
		// sectionBreak is skipped — only paragraph text is included
		expect(result.content).toBe("Title: Mixed\n\nParagraph\nAfter break\n");
	});

	it("concatenates multiple textRun elements within a paragraph", async () => {
		mockReadTokenRefresh();
		mockFetch.mockResolvedValueOnce({
			ok: true,
			json: async () => ({
				title: "MultiRun",
				body: {
					content: [
						{
							paragraph: {
								elements: [{ textRun: { content: "Hello " } }, { textRun: { content: "World\n" } }],
							},
						},
					],
				},
			}),
		});

		const result = await docsReadTool.handler({ documentId: "doc1" }, readEnv);
		expect(result.content).toBe("Title: MultiRun\n\nHello World\n");
	});
});

// ---------------------------------------------------------------------------
// google_docs_read handler
// ---------------------------------------------------------------------------

describe("docsReadTool.handler", () => {
	beforeEach(() => {
		mockFetch.mockReset();
		resetTokenCache();
	});

	it("refreshes read-only token then calls Docs API", async () => {
		mockReadTokenRefresh();
		mockFetch.mockResolvedValueOnce({
			ok: true,
			json: async () => ({ title: "My Doc", body: { content: [] } }),
		});

		await docsReadTool.handler({ documentId: "doc123" }, readEnv);

		// First call: token refresh
		expect(mockFetch.mock.calls[0]?.[0]).toBe("https://oauth2.googleapis.com/token");
		// Second call: Docs API
		expect(mockFetch.mock.calls[1]?.[0]).toBe("https://docs.googleapis.com/v1/documents/doc123");
	});

	it("passes Bearer token in Authorization header", async () => {
		mockReadTokenRefresh();
		mockFetch.mockResolvedValueOnce({
			ok: true,
			json: async () => ({ title: "Test", body: { content: [] } }),
		});

		await docsReadTool.handler({ documentId: "doc123" }, readEnv);

		const headers = mockFetch.mock.calls[1]?.[1]?.headers as Record<string, string>;
		expect(headers.Authorization).toBe("Bearer ya29.read-token");
	});

	it("returns extracted text content with title", async () => {
		mockReadTokenRefresh();
		mockFetch.mockResolvedValueOnce({
			ok: true,
			json: async () => ({
				title: "Report",
				body: {
					content: [{ paragraph: { elements: [{ textRun: { content: "Summary here.\n" } }] } }],
				},
			}),
		});

		const result = await docsReadTool.handler({ documentId: "doc123" }, readEnv);
		expect(result.content).toBe("Title: Report\n\nSummary here.\n");
	});

	it("uses 'Untitled' when doc has no title", async () => {
		mockReadTokenRefresh();
		mockFetch.mockResolvedValueOnce({
			ok: true,
			json: async () => ({
				body: { content: [] },
			}),
		});

		const result = await docsReadTool.handler({ documentId: "doc123" }, readEnv);
		expect(result.content).toBe("Title: Untitled\n\n");
	});

	it("uses extracted ID from full URL in API call", async () => {
		mockReadTokenRefresh();
		mockFetch.mockResolvedValueOnce({
			ok: true,
			json: async () => ({ title: "Test", body: { content: [] } }),
		});

		await docsReadTool.handler(
			{ documentId: "https://docs.google.com/document/d/myDocId42/edit" },
			readEnv,
		);

		const apiUrl = mockFetch.mock.calls[1]?.[0] as string;
		expect(apiUrl).toContain("/documents/myDocId42");
	});

	it("throws on Docs API error", async () => {
		mockReadTokenRefresh();
		mockFetch.mockResolvedValueOnce({
			ok: false,
			status: 404,
			statusText: "Not Found",
		});

		await expect(docsReadTool.handler({ documentId: "doc123" }, readEnv)).rejects.toThrow(
			"Google Docs API error: 404 Not Found",
		);
	});

	it("includes API error detail in thrown error", async () => {
		mockReadTokenRefresh();
		mockFetch.mockResolvedValueOnce({
			ok: false,
			status: 403,
			statusText: "Forbidden",
			json: async () => ({
				error: { message: "The caller does not have permission" },
			}),
		});

		await expect(docsReadTool.handler({ documentId: "doc123" }, readEnv)).rejects.toThrow(
			"Google Docs API error: 403 Forbidden — The caller does not have permission",
		);
	});

	it("throws on OAuth token refresh failure", async () => {
		mockFetch.mockResolvedValueOnce({
			ok: false,
			status: 401,
			statusText: "Unauthorized",
			text: async () => JSON.stringify({ error: "invalid_grant" }),
		});

		await expect(docsReadTool.handler({ documentId: "doc123" }, readEnv)).rejects.toThrow(
			"Google OAuth refresh failed: invalid_grant",
		);
	});
});

// ---------------------------------------------------------------------------
// google_docs_create handler
// ---------------------------------------------------------------------------

describe("docsCreateTool.handler", () => {
	beforeEach(() => {
		mockFetch.mockReset();
	});

	it("content-less create only calls POST /documents (no batchUpdate)", async () => {
		mockWriteTokenRefresh();
		mockFetch.mockResolvedValueOnce({
			ok: true,
			json: async () => ({ documentId: "newDoc1", title: "My Doc" }),
		});

		await docsCreateTool.handler({ title: "My Doc" }, writeEnv);

		// Only 2 fetch calls: token refresh + create
		expect(mockFetch).toHaveBeenCalledTimes(2);
		expect(mockFetch.mock.calls[1]?.[0]).toBe("https://docs.googleapis.com/v1/documents");
		expect(mockFetch.mock.calls[1]?.[1]).toHaveProperty("method", "POST");
	});

	it("create with content calls POST /documents then batchUpdate", async () => {
		mockWriteTokenRefresh();
		// Create response
		mockFetch.mockResolvedValueOnce({
			ok: true,
			json: async () => ({ documentId: "newDoc2", title: "Content Doc" }),
		});
		// batchUpdate response
		mockFetch.mockResolvedValueOnce({
			ok: true,
			json: async () => ({ replies: [] }),
		});

		await docsCreateTool.handler({ title: "Content Doc", content: "Hello world" }, writeEnv);

		// 3 fetch calls: token refresh + create + batchUpdate
		expect(mockFetch).toHaveBeenCalledTimes(3);

		// Verify batchUpdate call
		const batchUrl = mockFetch.mock.calls[2]?.[0] as string;
		expect(batchUrl).toBe("https://docs.googleapis.com/v1/documents/newDoc2:batchUpdate");

		const batchBody = JSON.parse(mockFetch.mock.calls[2]?.[1]?.body as string);
		expect(batchBody.requests).toEqual([
			{ insertText: { location: { index: 1 }, text: "Hello world" } },
		]);
	});

	it("returns ActionReceipt with correct fields", async () => {
		mockWriteTokenRefresh();
		mockFetch.mockResolvedValueOnce({
			ok: true,
			json: async () => ({ documentId: "receiptDoc", title: "Receipt Test" }),
		});

		const result = await docsCreateTool.handler({ title: "Receipt Test" }, writeEnv);

		expect(result.receipt).toEqual({
			action: "created",
			resourceId: "receiptDoc",
			resourceUrl: "https://docs.google.com/document/d/receiptDoc/edit",
			verified: true,
		});
	});

	it("returns content with documentId and title", async () => {
		mockWriteTokenRefresh();
		mockFetch.mockResolvedValueOnce({
			ok: true,
			json: async () => ({ documentId: "docXYZ", title: "Title Here" }),
		});

		const result = await docsCreateTool.handler({ title: "Title Here" }, writeEnv);
		const parsed = JSON.parse(result.content);
		expect(parsed.documentId).toBe("docXYZ");
		expect(parsed.title).toBe("Title Here");
	});

	it("injects Bearer token into API request", async () => {
		mockWriteTokenRefresh();
		mockFetch.mockResolvedValueOnce({
			ok: true,
			json: async () => ({ documentId: "doc1" }),
		});

		await docsCreateTool.handler({ title: "Test" }, writeEnv);

		const headers = mockFetch.mock.calls[1]?.[1]?.headers as Record<string, string>;
		expect(headers.Authorization).toBe("Bearer ya29.write-token");
	});

	it("throws on create API error", async () => {
		mockWriteTokenRefresh();
		mockFetch.mockResolvedValueOnce({
			ok: false,
			status: 403,
			statusText: "Forbidden",
		});

		await expect(docsCreateTool.handler({ title: "Fail" }, writeEnv)).rejects.toThrow(
			"Google Docs create failed: 403 Forbidden",
		);
	});

	it("throws on batchUpdate API error after successful create", async () => {
		mockWriteTokenRefresh();
		mockFetch.mockResolvedValueOnce({
			ok: true,
			json: async () => ({ documentId: "newDoc" }),
		});
		mockFetch.mockResolvedValueOnce({
			ok: false,
			status: 400,
			statusText: "Bad Request",
		});

		await expect(
			docsCreateTool.handler({ title: "Doc", content: "text" }, writeEnv),
		).rejects.toThrow("Google Docs batchUpdate failed: 400 Bad Request");
	});
});

// ---------------------------------------------------------------------------
// google_docs_append handler
// ---------------------------------------------------------------------------

describe("docsAppendTool.handler", () => {
	beforeEach(() => {
		mockFetch.mockReset();
	});

	it("sends insertText at endIndex - 1 with newline prepended", async () => {
		mockWriteTokenRefresh();
		// GET doc response with endIndex 50
		mockFetch.mockResolvedValueOnce({
			ok: true,
			json: async () => ({
				body: {
					content: [
						{ endIndex: 10, paragraph: { elements: [] } },
						{ endIndex: 50, paragraph: { elements: [] } },
					],
				},
			}),
		});
		// batchUpdate response
		mockFetch.mockResolvedValueOnce({
			ok: true,
			json: async () => ({ replies: [] }),
		});

		await docsAppendTool.handler({ documentId: "appendDoc", content: "New text" }, writeEnv);

		// 3 calls: token + GET doc + batchUpdate
		expect(mockFetch).toHaveBeenCalledTimes(3);

		const batchBody = JSON.parse(mockFetch.mock.calls[2]?.[1]?.body as string);
		expect(batchBody.requests).toEqual([
			{ insertText: { location: { index: 49 }, text: "\nNew text" } },
		]);
	});

	it("returns ActionReceipt with action 'appended'", async () => {
		mockWriteTokenRefresh();
		mockFetch.mockResolvedValueOnce({
			ok: true,
			json: async () => ({
				body: { content: [{ endIndex: 10 }] },
			}),
		});
		mockFetch.mockResolvedValueOnce({
			ok: true,
			json: async () => ({ replies: [] }),
		});

		const result = await docsAppendTool.handler(
			{ documentId: "appendDoc", content: "More" },
			writeEnv,
		);

		expect(result.receipt).toEqual({
			action: "appended",
			resourceId: "appendDoc",
			resourceUrl: "https://docs.google.com/document/d/appendDoc/edit",
			verified: true,
		});
	});

	it("returns content with documentId and appended flag", async () => {
		mockWriteTokenRefresh();
		mockFetch.mockResolvedValueOnce({
			ok: true,
			json: async () => ({
				body: { content: [{ endIndex: 5 }] },
			}),
		});
		mockFetch.mockResolvedValueOnce({
			ok: true,
			json: async () => ({ replies: [] }),
		});

		const result = await docsAppendTool.handler({ documentId: "doc42", content: "text" }, writeEnv);

		const parsed = JSON.parse(result.content);
		expect(parsed.documentId).toBe("doc42");
		expect(parsed.appended).toBe(true);
	});

	it("parses full URL in documentId", async () => {
		mockWriteTokenRefresh();
		mockFetch.mockResolvedValueOnce({
			ok: true,
			json: async () => ({
				body: { content: [{ endIndex: 5 }] },
			}),
		});
		mockFetch.mockResolvedValueOnce({
			ok: true,
			json: async () => ({ replies: [] }),
		});

		await docsAppendTool.handler(
			{
				documentId: "https://docs.google.com/document/d/urlDocId/edit",
				content: "appended",
			},
			writeEnv,
		);

		const getUrl = mockFetch.mock.calls[1]?.[0] as string;
		expect(getUrl).toBe("https://docs.googleapis.com/v1/documents/urlDocId");
	});

	it("throws on GET doc error", async () => {
		mockWriteTokenRefresh();
		mockFetch.mockResolvedValueOnce({
			ok: false,
			status: 404,
			statusText: "Not Found",
		});

		await expect(
			docsAppendTool.handler({ documentId: "missing", content: "text" }, writeEnv),
		).rejects.toThrow("Google Docs read failed: 404 Not Found");
	});

	it("throws on batchUpdate error", async () => {
		mockWriteTokenRefresh();
		mockFetch.mockResolvedValueOnce({
			ok: true,
			json: async () => ({
				body: { content: [{ endIndex: 5 }] },
			}),
		});
		mockFetch.mockResolvedValueOnce({
			ok: false,
			status: 500,
			statusText: "Internal Server Error",
		});

		await expect(
			docsAppendTool.handler({ documentId: "doc1", content: "text" }, writeEnv),
		).rejects.toThrow("Google Docs append failed: 500 Internal Server Error");
	});
});

// ---------------------------------------------------------------------------
// google_docs_update handler
// ---------------------------------------------------------------------------

describe("docsUpdateTool.handler", () => {
	beforeEach(() => {
		mockFetch.mockReset();
	});

	it("normal doc (endIndex > 2): sends deleteContentRange then insertText", async () => {
		mockWriteTokenRefresh();
		// GET doc with endIndex 100 (non-empty)
		mockFetch.mockResolvedValueOnce({
			ok: true,
			json: async () => ({
				body: { content: [{ endIndex: 100 }] },
			}),
		});
		// batchUpdate response
		mockFetch.mockResolvedValueOnce({
			ok: true,
			json: async () => ({ replies: [] }),
		});

		await docsUpdateTool.handler({ documentId: "updateDoc", content: "Replacement" }, writeEnv);

		const batchBody = JSON.parse(mockFetch.mock.calls[2]?.[1]?.body as string);
		expect(batchBody.requests).toHaveLength(2);
		expect(batchBody.requests[0]).toEqual({
			deleteContentRange: {
				range: { startIndex: 1, endIndex: 99 },
			},
		});
		expect(batchBody.requests[1]).toEqual({
			insertText: { location: { index: 1 }, text: "Replacement" },
		});
	});

	it("empty doc (endIndex <= 2): only sends insertText (no delete)", async () => {
		mockWriteTokenRefresh();
		// GET doc with endIndex 2 (empty body — just the trailing newline)
		mockFetch.mockResolvedValueOnce({
			ok: true,
			json: async () => ({
				body: { content: [{ endIndex: 2 }] },
			}),
		});
		// batchUpdate response
		mockFetch.mockResolvedValueOnce({
			ok: true,
			json: async () => ({ replies: [] }),
		});

		await docsUpdateTool.handler({ documentId: "emptyDoc", content: "New content" }, writeEnv);

		const batchBody = JSON.parse(mockFetch.mock.calls[2]?.[1]?.body as string);
		expect(batchBody.requests).toHaveLength(1);
		expect(batchBody.requests[0]).toEqual({
			insertText: { location: { index: 1 }, text: "New content" },
		});
	});

	it("returns ActionReceipt with action 'updated'", async () => {
		mockWriteTokenRefresh();
		mockFetch.mockResolvedValueOnce({
			ok: true,
			json: async () => ({
				body: { content: [{ endIndex: 50 }] },
			}),
		});
		mockFetch.mockResolvedValueOnce({
			ok: true,
			json: async () => ({ replies: [] }),
		});

		const result = await docsUpdateTool.handler(
			{ documentId: "updateDoc", content: "replaced" },
			writeEnv,
		);

		expect(result.receipt).toEqual({
			action: "updated",
			resourceId: "updateDoc",
			resourceUrl: "https://docs.google.com/document/d/updateDoc/edit",
			verified: true,
		});
	});

	it("returns content with documentId and updated flag", async () => {
		mockWriteTokenRefresh();
		mockFetch.mockResolvedValueOnce({
			ok: true,
			json: async () => ({
				body: { content: [{ endIndex: 10 }] },
			}),
		});
		mockFetch.mockResolvedValueOnce({
			ok: true,
			json: async () => ({ replies: [] }),
		});

		const result = await docsUpdateTool.handler({ documentId: "doc99", content: "text" }, writeEnv);

		const parsed = JSON.parse(result.content);
		expect(parsed.documentId).toBe("doc99");
		expect(parsed.updated).toBe(true);
	});

	it("throws on GET doc error", async () => {
		mockWriteTokenRefresh();
		mockFetch.mockResolvedValueOnce({
			ok: false,
			status: 404,
			statusText: "Not Found",
		});

		await expect(
			docsUpdateTool.handler({ documentId: "missing", content: "text" }, writeEnv),
		).rejects.toThrow("Google Docs read failed: 404 Not Found");
	});

	it("throws on batchUpdate error", async () => {
		mockWriteTokenRefresh();
		mockFetch.mockResolvedValueOnce({
			ok: true,
			json: async () => ({
				body: { content: [{ endIndex: 50 }] },
			}),
		});
		mockFetch.mockResolvedValueOnce({
			ok: false,
			status: 400,
			statusText: "Bad Request",
		});

		await expect(
			docsUpdateTool.handler({ documentId: "doc1", content: "text" }, writeEnv),
		).rejects.toThrow("Google Docs update failed: 400 Bad Request");
	});

	it("handles endIndex of 1 (minimal empty doc) as no delete needed", async () => {
		mockWriteTokenRefresh();
		mockFetch.mockResolvedValueOnce({
			ok: true,
			json: async () => ({
				body: { content: [{ endIndex: 1 }] },
			}),
		});
		mockFetch.mockResolvedValueOnce({
			ok: true,
			json: async () => ({ replies: [] }),
		});

		await docsUpdateTool.handler({ documentId: "minDoc", content: "Content" }, writeEnv);

		const batchBody = JSON.parse(mockFetch.mock.calls[2]?.[1]?.body as string);
		// endIndex 1 <= 2, so no delete
		expect(batchBody.requests).toHaveLength(1);
		expect(batchBody.requests[0]).toEqual({
			insertText: { location: { index: 1 }, text: "Content" },
		});
	});
});
