import { z } from "zod";
import { validateEgressDestination } from "../security/ssrf-guard";
import type { Env } from "../types";

export const BraveSearchSchema = z.object({
	query: z.string().min(1, "Search query is required"),
	count: z.number().int().min(1).max(20).default(5),
});

export async function braveSearch(
	args: z.infer<typeof BraveSearchSchema>,
	env: Pick<Env, "BRAVE_SEARCH_KEY">,
): Promise<{ content: string }> {
	const input = BraveSearchSchema.parse(args);
	const url = `https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(input.query)}&count=${input.count}`;
	validateEgressDestination(new URL(url));

	const res = await fetch(url, {
		headers: {
			Accept: "application/json",
			"X-Subscription-Token": env.BRAVE_SEARCH_KEY,
		},
	});

	if (!res.ok) {
		throw new Error(`Brave search failed: ${res.status} ${res.statusText}`);
	}
	const data = await res.json();
	return { content: JSON.stringify(data) };
}

export const braveSearchTool = {
	name: "brave_search",
	description: "Search the web using Brave Search API",
	inputSchema: BraveSearchSchema,
	requiresHitl: false as const,
	credentialKey: "BRAVE_SEARCH_KEY",
	handler: braveSearch,
};
