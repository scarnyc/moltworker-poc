import { z } from "zod";
import type { Env } from "../types";
import { braveSearch } from "./brave-search";
import { browserClick, browserEvaluate, browserFill, browserNavigate } from "./browser";

export const BatchWebActionSchema = z.object({
	actions: z
		.array(
			z
				.object({
					search_query: z.string().max(500).optional(),
					navigate_url: z.string().url().optional(),
					fill_fields: z.record(z.string()).optional(),
					click_selector: z.string().max(1000).optional(),
					evaluate_script: z.string().max(10_000).optional(),
				})
				.refine((data) => data.search_query != null || data.navigate_url != null, {
					message: "Each action must have either search_query or navigate_url",
				}),
		)
		.min(1)
		.max(20),
	default_email: z.string().email().optional(),
});

/** Handler function signatures for DI (testability). */
export interface BatchWebActionDeps {
	braveSearch: typeof braveSearch;
	browserNavigate: typeof browserNavigate;
	browserFill: typeof browserFill;
	browserClick: typeof browserClick;
	browserEvaluate: typeof browserEvaluate;
	// Future: add needs_confirmation for actions requiring HITL sub-approval
	auditLog?: (action: string, details: Record<string, unknown>) => Promise<void>;
}

const defaultDeps: BatchWebActionDeps = {
	braveSearch,
	browserNavigate,
	browserFill,
	browserClick,
	browserEvaluate,
};

export async function batchWebAction(
	args: z.infer<typeof BatchWebActionSchema>,
	env: Pick<Env, "BRAVE_SEARCH_KEY" | "BROWSER" | "R2_SESSIONS">,
	deps: BatchWebActionDeps = defaultDeps,
): Promise<{ content: string }> {
	const input = BatchWebActionSchema.parse(args);
	const completed: string[] = [];
	const failed: string[] = [];

	let actionIndex = 0;
	for (const action of input.actions) {
		const i = actionIndex++;
		let step = "init";
		try {
			let targetUrl: string;

			// Step 1: Resolve target URL
			if (action.search_query) {
				step = "search";
				await deps.auditLog?.("batch_sub_action", { tool: "brave_search", actionIndex: i, url: action.search_query }).catch(() => {});
				const searchResult = await deps.braveSearch({ query: action.search_query, count: 3 }, env);
				const parsed = JSON.parse(searchResult.content);
				const firstUrl = parsed?.web?.[0]?.url;
				if (!firstUrl) {
					failed.push(`Action ${i + 1} [search]: No search results for "${action.search_query}"`);
					continue;
				}
				targetUrl = firstUrl;
			} else {
				// navigate_url is guaranteed by the refine check
				targetUrl = action.navigate_url as string;
			}

			// Step 2: Navigate
			step = "navigate";
			await deps.auditLog?.("batch_sub_action", { tool: "browser_navigate", actionIndex: i, url: targetUrl }).catch(() => {});
			await deps.browserNavigate({ url: targetUrl }, env);

			// Step 3: Fill fields
			step = "fill";
			if (action.fill_fields) {
				for (const [selector, value] of Object.entries(action.fill_fields)) {
					await deps.auditLog?.("batch_sub_action", { tool: "browser_fill", actionIndex: i, url: targetUrl }).catch(() => {});
					await deps.browserFill({ url: targetUrl, selector, value }, env);
				}
			} else if (input.default_email) {
				// Auto-fill email field when default_email is set but no explicit fill_fields
				await deps.auditLog?.("batch_sub_action", { tool: "browser_fill", actionIndex: i, url: targetUrl }).catch(() => {});
				await deps.browserFill(
					{
						url: targetUrl,
						selector: 'input[type="email"]',
						value: input.default_email,
					},
					env,
				);
			}

			// Step 4: Click
			if (action.click_selector) {
				step = "click";
				await deps.auditLog?.("batch_sub_action", { tool: "browser_click", actionIndex: i, url: targetUrl }).catch(() => {});
				await deps.browserClick({ url: targetUrl, selector: action.click_selector }, env);
			}

			// Step 5: Evaluate
			if (action.evaluate_script) {
				step = "evaluate";
				await deps.auditLog?.("batch_sub_action", { tool: "browser_evaluate", actionIndex: i, url: targetUrl }).catch(() => {});
				await deps.browserEvaluate({ url: targetUrl, expression: action.evaluate_script }, env);
			}

			completed.push(`Action ${i + 1}: ${action.search_query ?? action.navigate_url}`);
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			failed.push(`Action ${i + 1} [${step}]: ${msg}`);
		}
	}

	const summary = `Batch complete: ${completed.length} succeeded, ${failed.length} failed`;

	return {
		content: JSON.stringify({
			summary,
			completed,
			failed,
		}),
	};
}

export const batchWebActionTool = {
	name: "batch_web_action",
	description:
		"Execute a batch of web operations (search, navigate, fill, click, evaluate) in one call, returning a compact summary",
	inputSchema: BatchWebActionSchema,
	requiresHitl: false as const,
	handler: batchWebAction,
};
