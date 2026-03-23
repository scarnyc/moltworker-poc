/**
 * Shared R2 response polling — used by both scheduled briefings and
 * ad-hoc Telegram delegation to wait for OpenClaw's response file.
 *
 * OpenClaw writes its response to `sessions/{id}/current/response.md`
 * in R2 when done. This module polls that key at a fixed interval
 * until the file appears or a timeout is reached.
 */

/** Default polling interval: 10 seconds between R2 get() attempts. */
export const POLL_INTERVAL_MS = 10_000;

/** Default polling timeout: 5 minutes max wait for OpenClaw response. */
export const POLL_TIMEOUT_MS = 300_000;

/** Max consecutive R2 errors before bailing early (non-transient failure). */
const MAX_CONSECUTIVE_ERRORS = 5;

/**
 * Poll R2 for a response file, returning its text content or null on timeout.
 *
 * Retries on any R2 error (including transient network issues). Bails early
 * with an error if MAX_CONSECUTIVE_ERRORS consecutive failures occur, since
 * that indicates a non-transient problem (misconfigured binding, auth, etc.).
 */
export async function pollForResponse(
	r2: R2Bucket,
	key: string,
	timeoutMs: number = POLL_TIMEOUT_MS,
	intervalMs: number = POLL_INTERVAL_MS,
): Promise<string | null> {
	const deadline = Date.now() + timeoutMs;
	let consecutiveErrors = 0;

	while (Date.now() < deadline) {
		try {
			const obj = await r2.get(key);
			consecutiveErrors = 0; // Reset on any successful call (even if obj is null)
			if (obj) {
				const text = await obj.text();
				// Skip empty responses — FUSE syncs the 0-byte file before
				// OpenClaw finishes writing. Keep polling until content appears.
				if (text.length > 0) {
					return text;
				}
			}
		} catch (err) {
			consecutiveErrors++;
			const errMsg = err instanceof Error ? err.message : String(err);
			console.error(
				`[poll-response] R2 error polling ${key} (${consecutiveErrors}/${MAX_CONSECUTIVE_ERRORS}): ${errMsg}`,
			);
			if (consecutiveErrors >= MAX_CONSECUTIVE_ERRORS) {
				throw new Error(
					`R2 polling failed after ${MAX_CONSECUTIVE_ERRORS} consecutive errors: ${errMsg}`,
					{ cause: err },
				);
			}
		}
		await new Promise((resolve) => setTimeout(resolve, intervalMs));
	}
	return null;
}
