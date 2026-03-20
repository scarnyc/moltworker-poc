/**
 * Path whitelist (Invariant #12).
 *
 * Restricts file access to allowed container paths.
 * Normalizes paths to prevent traversal attacks (../../etc/passwd).
 */

export const ALLOWED_CONTAINER_PATHS = [
	"/root/.openclaw/",
	"/root/skills/",
	"/root/.sessions/",
	"/tmp/",
] as const;

export function isPathAllowed(
	requestedPath: string,
	allowedRoots: readonly string[] = ALLOWED_CONTAINER_PATHS,
): boolean {
	// Normalize: resolve .. and multiple slashes
	const normalized = normalizePath(requestedPath);

	// Check against allowed roots
	return allowedRoots.some((root) => normalized.startsWith(root));
}

function normalizePath(path: string): string {
	// Decode URL encoding recursively to catch double/triple-encoded evasion
	// e.g., %252e%252e → %2e%2e → .. (needs two decode passes)
	let decoded: string;
	try {
		decoded = path;
		const MAX_DECODE_PASSES = 5;
		for (let i = 0; i < MAX_DECODE_PASSES; i++) {
			const next = decodeURIComponent(decoded);
			if (next === decoded) break; // Stable — no more encoding
			decoded = next;
		}
	} catch {
		return "/__INVALID_PATH__/"; // Malformed encoding — deny
	}

	// Reject null bytes (path truncation attack)
	if (decoded.includes("\0")) {
		return "/__INVALID_PATH__/";
	}

	// Empty or root-only path
	if (decoded === "" || decoded === "/") {
		return "/__EMPTY_PATH__/";
	}

	// Split into segments
	const segments = decoded.split("/").filter(Boolean);
	const resolved: string[] = [];

	for (const segment of segments) {
		if (segment === "..") {
			resolved.pop(); // Go up one level
		} else if (segment !== ".") {
			resolved.push(segment);
		}
	}

	return `/${resolved.join("/")}/`;
}
