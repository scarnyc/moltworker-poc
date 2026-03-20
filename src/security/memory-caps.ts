/**
 * Memory size caps (Invariant #4).
 *
 * Enforces per-entry and per-session size limits for agent memory writes.
 * Prevents unbounded memory consumption by the agent.
 */

export interface MemoryCapsConfig {
	readonly maxEntryBytes: number;
	readonly maxSessionBytes: number;
}

export const DEFAULT_MEMORY_CAPS: Readonly<MemoryCapsConfig> = Object.freeze({
	maxEntryBytes: 256 * 1024, // 256KB per entry
	maxSessionBytes: 10 * 1024 * 1024, // 10MB per session
});

export interface MemoryCapResult {
	readonly allowed: boolean;
	readonly reason?: string;
}

export function validateMemoryWrite(
	data: string | ArrayBuffer,
	caps: MemoryCapsConfig = DEFAULT_MEMORY_CAPS,
): MemoryCapResult {
	const size =
		typeof data === "string" ? new TextEncoder().encode(data).byteLength : data.byteLength;

	if (size > caps.maxEntryBytes) {
		return {
			allowed: false,
			reason: `Entry size ${size} bytes exceeds maximum ${caps.maxEntryBytes} bytes`,
		};
	}

	return { allowed: true };
}

export function validateSessionSize(
	currentBytes: number,
	newBytes: number,
	caps: MemoryCapsConfig = DEFAULT_MEMORY_CAPS,
): MemoryCapResult {
	const total = currentBytes + newBytes;
	if (total > caps.maxSessionBytes) {
		return {
			allowed: false,
			reason: `Session size ${total} bytes would exceed maximum ${caps.maxSessionBytes} bytes`,
		};
	}
	return { allowed: true };
}
