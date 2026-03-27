import { z } from "zod";
import { validateEgressUrl } from "../security/network-policy";
import type { Env } from "../types";

export const BraveSearchSchema = z.object({
	query: z.string().min(1, "Search query is required"),
	count: z.number().int().min(1).max(20).default(5),
});

interface BraveWebResult {
	title: string;
	url: string;
	description: string;
	age?: string;
}

interface BraveNewsResult {
	title: string;
	url: string;
	description: string;
}

interface BraveInfobox {
	title: string;
	description: string;
	url: string;
}

interface BraveExtractedResults {
	web: BraveWebResult[];
	news: BraveNewsResult[];
	infobox: BraveInfobox | null;
	query: unknown;
}

/** Extract only essential fields from Brave Search API response to reduce token usage. */
export function extractBraveResults(
	data: Record<string, unknown>,
	count: number,
): BraveExtractedResults {
	const webResults = (data?.web as Record<string, unknown>)?.results;
	const webArray = Array.isArray(webResults) ? webResults : [];
	const web: BraveWebResult[] = webArray.slice(0, count).map((r: Record<string, unknown>) => ({
		title: (r.title as string) ?? "",
		url: (r.url as string) ?? "",
		description: typeof r.description === "string" ? r.description.slice(0, 300) : "",
		...(r.age !== undefined ? { age: r.age as string } : {}),
	}));

	const newsResults = (data?.news as Record<string, unknown>)?.results;
	const newsArray = Array.isArray(newsResults) ? newsResults : [];
	const news: BraveNewsResult[] = newsArray.slice(0, 3).map((r: Record<string, unknown>) => ({
		title: (r.title as string) ?? "",
		url: (r.url as string) ?? "",
		description: typeof r.description === "string" ? r.description.slice(0, 200) : "",
	}));

	const infoboxResults = (data?.infobox as Record<string, unknown>)?.results;
	const firstInfobox = Array.isArray(infoboxResults) ? infoboxResults[0] : undefined;
	const infobox: BraveInfobox | null = firstInfobox
		? {
				title: (firstInfobox.title as string) ?? "",
				description:
					typeof firstInfobox.description === "string"
						? firstInfobox.description.slice(0, 500)
						: "",
				url: (firstInfobox.url as string) ?? "",
			}
		: null;

	return {
		web,
		news,
		infobox,
		query: data?.query,
	};
}

export async function braveSearch(
	args: z.infer<typeof BraveSearchSchema>,
	env: Pick<Env, "BRAVE_SEARCH_KEY">,
): Promise<{ content: string }> {
	const input = BraveSearchSchema.parse(args);
	const url = `https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(input.query)}&count=${input.count}`;
	validateEgressUrl(url);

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
	return {
		content: JSON.stringify(extractBraveResults(data as Record<string, unknown>, input.count)),
	};
}

export const braveSearchTool = {
	name: "brave_search",
	description: "Search the web using Brave Search API",
	inputSchema: BraveSearchSchema,
	requiresHitl: false as const,
	credentialKey: "BRAVE_SEARCH_KEY",
	handler: braveSearch,
};
