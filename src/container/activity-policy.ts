/**
 * Container activity timeout policy — pure decision logic.
 *
 * Separated from openclaw-do.ts so it can be unit-tested without
 * importing @cloudflare/containers (which requires the CF runtime).
 */

/** Max times onActivityExpired() can extend. 12 × 10m = 2-hour hard cap. */
export const MAX_EXTENSIONS = 12;

/** DO storage key for the extension counter. */
export const EXTENSIONS_STORAGE_KEY = "__openclaw_extensions";

/**
 * Determines whether onActivityExpired() should stop the container
 * or extend its lifetime.
 *
 * @param status - Container state from getState().status
 * @param extensions - Current extension count (1-indexed, already incremented)
 * @param maxExtensions - Hard cap on extensions
 */
export function shouldStopContainer(
	status: string,
	extensions: number,
	maxExtensions: number,
): "extend" | "stop" | "max-exceeded" {
	if (status === "stopped" || status === "stopped_with_code") return "stop";
	if (extensions > maxExtensions) return "max-exceeded";
	return "extend";
}
