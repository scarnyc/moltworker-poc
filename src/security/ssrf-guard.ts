import { EgressError } from "../errors";

const BLOCKED_HOSTS = new Set([
	"localhost",
	"metadata.google.internal",
	"metadata.google.internal.", // trailing dot
	"169.254.170.2", // AWS ECS task metadata
]);

function isBlockedIP(hostname: string): boolean {
	if (hostname === "[::1]" || hostname === "::1") return true;

	// Block all IPv6 — allowlist in network-policy if needed
	if (hostname.includes(":")) return true;

	const parts = hostname.replace(/^\[|\]$/g, "").split(".");
	if (parts.length !== 4) {
		// Could be decimal/hex encoded IP — fail closed
		return /^\d+$/.test(hostname);
	}

	const octets = parts.map(Number);
	if (octets.some((o) => Number.isNaN(o) || o < 0 || o > 255)) return false;

	const [a, b] = octets;

	if (a === 0) return true; // 0.0.0.0/8
	if (a === 127) return true; // 127.0.0.0/8
	if (a === 10) return true; // 10.0.0.0/8
	if (a === 172 && b !== undefined && b >= 16 && b <= 31) return true; // 172.16.0.0/12
	if (a === 192 && b === 168) return true; // 192.168.0.0/16
	if (a === 169 && b === 254) return true; // 169.254.0.0/16

	return false;
}

export function validateEgressDestination(url: URL): void {
	if (url.protocol !== "https:") {
		throw new EgressError(`Only HTTPS destinations allowed, got ${url.protocol}`);
	}

	const hostname = url.hostname.toLowerCase();

	if (BLOCKED_HOSTS.has(hostname)) {
		throw new EgressError(`Blocked host: ${hostname}`);
	}

	if (isBlockedIP(hostname)) {
		throw new EgressError(`Blocked IP range: ${hostname}`);
	}
}
