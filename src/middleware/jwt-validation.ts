import type { MiddlewareHandler } from "hono";
import { AuthenticationError } from "../errors";
import type { Env, JwtClaims } from "../types";

declare module "hono" {
	interface ContextVariableMap {
		userId: string;
		jwtClaims: JwtClaims | null;
	}
}

export const jwtValidationMiddleware: MiddlewareHandler<{
	Bindings: Env;
}> = async (c, next) => {
	const jwtHeader = c.req.header("CF-Access-Jwt-Assertion");

	if (!jwtHeader) {
		if (c.env.ENVIRONMENT === "development") {
			c.set("userId", "dev-user");
			c.set("jwtClaims", null);
			await next();
			return;
		}
		throw new AuthenticationError("Missing CF-Access-Jwt-Assertion header");
	}

	try {
		const parts = jwtHeader.split(".");
		if (parts.length !== 3) {
			throw new AuthenticationError("Malformed JWT: expected 3 parts");
		}

		const payloadB64 = parts[1];
		if (!payloadB64) {
			throw new AuthenticationError("Malformed JWT: missing payload");
		}
		const payload = JSON.parse(atob(payloadB64.replace(/-/g, "+").replace(/_/g, "/"))) as JwtClaims;

		const now = Math.floor(Date.now() / 1000);
		if (payload.exp && payload.exp < now) {
			throw new AuthenticationError("JWT expired");
		}

		c.set("userId", payload.sub || payload.email || "unknown");
		c.set("jwtClaims", payload);
	} catch (err) {
		if (err instanceof AuthenticationError) throw err;
		throw new AuthenticationError("Invalid JWT");
	}

	await next();
};
