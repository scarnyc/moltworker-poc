import { z } from "zod";

const BriefingSectionSchema = z.object({
	title: z.string().min(1),
	content: z.string().min(1),
});

export const BriefingSummarySchema = z.object({
	date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
	sections: z.array(BriefingSectionSchema).min(1),
	action_items: z.array(z.string()).default([]),
	overall_summary: z.string().min(1).max(2000),
});

export type BriefingSummary = z.infer<typeof BriefingSummarySchema>;
