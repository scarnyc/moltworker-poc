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
	// Split into segments
	const segments = path.split("/").filter(Boolean);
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
