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
	// Decode URL encoding to catch %2e%2e and %2f evasion
	let decoded: string;
	try {
		decoded = decodeURIComponent(path);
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
