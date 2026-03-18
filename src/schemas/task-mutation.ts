import { z } from "zod";

export const TaskSectionSchema = z.enum(["active", "waiting_on", "someday", "done"]);

export const CreateTaskSchema = z.object({
	text: z.string().min(1).max(1000),
	section: TaskSectionSchema.default("active"),
	priority: z.number().int().min(0).max(10).default(0),
	metadata: z.record(z.unknown()).default({}),
});

export const UpdateTaskSchema = z.object({
	id: z.string().length(32),
	text: z.string().min(1).max(1000).optional(),
	section: TaskSectionSchema.optional(),
	priority: z.number().int().min(0).max(10).optional(),
	metadata: z.record(z.unknown()).optional(),
});

export const DeleteTaskSchema = z.object({
	id: z.string().length(32),
});

export const ListTasksSchema = z.object({
	section: TaskSectionSchema.optional(),
});

export type CreateTaskInput = z.infer<typeof CreateTaskSchema>;
export type UpdateTaskInput = z.infer<typeof UpdateTaskSchema>;
export type DeleteTaskInput = z.infer<typeof DeleteTaskSchema>;
export type ListTasksInput = z.infer<typeof ListTasksSchema>;
