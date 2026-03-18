import { z } from "zod";

const EmailEntrySchema = z.object({
	sender: z.string().min(1),
	subject: z.string(),
	snippet: z.string(),
	date: z.string().datetime().optional(),
	labels: z.array(z.string()).default([]),
});

const CalendarEntrySchema = z.object({
	title: z.string().min(1),
	start_time: z.string().datetime(),
	end_time: z.string().datetime(),
	location: z.string().default(""),
	attendees: z.array(z.string()).default([]),
});

const JiraEntrySchema = z.object({
	key: z.string().regex(/^[A-Z]+-\d+$/),
	summary: z.string().min(1),
	status: z.string().min(1),
	assignee: z.string().default("unassigned"),
	priority: z.string().default("Medium"),
});

const GranolaEntrySchema = z.object({
	title: z.string().min(1),
	date: z.string(),
	key_points: z.array(z.string()).default([]),
	action_items: z.array(z.string()).default([]),
});

const NewsEntrySchema = z.object({
	title: z.string().min(1),
	source: z.string().min(1),
	url: z.string().url(),
	summary: z.string().default(""),
});

const TaskUpdateEntrySchema = z.object({
	action: z.enum(["create", "update", "delete", "complete"]),
	text: z.string().optional(),
	id: z.string().optional(),
	section: z.string().optional(),
});

export const ComprehensiveUpdateSchema = z.object({
	email_summary: z.array(EmailEntrySchema),
	calendar_summary: z.array(CalendarEntrySchema),
	jira_summary: z.array(JiraEntrySchema),
	granola_summary: z.array(GranolaEntrySchema),
	news_summary: z.array(NewsEntrySchema),
	task_updates: z.array(TaskUpdateEntrySchema).default([]),
	briefing_text: z.string().min(1).max(10_000),
});

export type ComprehensiveUpdate = z.infer<typeof ComprehensiveUpdateSchema>;
