/**
 * Constant-time string comparison to prevent timing attacks.
 *
 * Used for authenticating shared secrets (SANDBOX_AUTH_TOKEN, TELEGRAM_WEBHOOK_SECRET,
 * ADMIN_API_KEY). Prevents byte-by-byte brute-forcing via response-time analysis.
 *
 * Security properties:
 * - Different-length strings still burn time to avoid leaking expected length
 * - Uses crypto.subtle.timingSafeEqual when available (Cloudflare Workers runtime)
 * - Falls back to manual XOR comparison for non-Workers environments (tests)
 */
export function timingSafeEqual(a: string, b: string): boolean {
	const encoder = new TextEncoder();
	const bufA = encoder.encode(a);
	const bufB = encoder.encode(b);

	if (bufA.byteLength !== bufB.byteLength) {
		// Still do a comparison to avoid leaking length info via timing
		const dummy = new Uint8Array(bufA.byteLength);
		crypto.subtle.timingSafeEqual?.(bufA, dummy);
		return false;
	}

	// Workers runtime provides crypto.subtle.timingSafeEqual
	if (typeof crypto.subtle.timingSafeEqual === "function") {
		return crypto.subtle.timingSafeEqual(bufA, bufB);
	}

	// Fallback: manual constant-time comparison
	let result = 0;
	for (let i = 0; i < bufA.byteLength; i++) {
		result |= (bufA[i] ?? 0) ^ (bufB[i] ?? 0);
	}
	return result === 0;
}
