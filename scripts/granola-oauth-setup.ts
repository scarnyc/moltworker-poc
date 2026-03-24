#!/usr/bin/env npx tsx
/**
 * Granola MCP OAuth Token Setup — one-time local script.
 *
 * Registers as an OAuth client (DCR) and runs the PKCE authorization
 * flow to obtain tokens for the Granola MCP server.
 *
 * Usage:
 *   npx tsx scripts/granola-oauth-setup.ts
 *
 * No prerequisites — DCR handles client registration automatically.
 * After running, store the 3 secrets via wrangler secret put.
 */

import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { createInterface } from "node:readline";
import { URL } from "node:url";
import { execFile } from "node:child_process";

const REDIRECT_URI = "http://localhost:3456/callback";
const DCR_URL = "https://mcp-auth.granola.ai/oauth2/register";
const AUTH_URL = "https://mcp-auth.granola.ai/oauth2/authorize";
const TOKEN_URL = "https://mcp-auth.granola.ai/oauth2/token";

function prompt(question: string): Promise<string> {
	const rl = createInterface({ input: process.stdin, output: process.stderr });
	return new Promise((resolve) => {
		rl.question(question, (answer) => {
			rl.close();
			resolve(answer.trim());
		});
	});
}

function generatePKCE(): { verifier: string; challenge: string } {
	const verifier = randomBytes(32).toString("base64url");
	const challenge = createHash("sha256").update(verifier).digest("base64url");
	return { verifier, challenge };
}

async function registerClient(): Promise<string> {
	console.log("Registering OAuth client via DCR...");

	const res = await fetch(DCR_URL, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({
			redirect_uris: [REDIRECT_URI],
			grant_types: ["authorization_code", "refresh_token"],
			response_types: ["code"],
			token_endpoint_auth_method: "none",
			client_name: "moltworker",
		}),
	});

	if (!res.ok) {
		const text = await res.text();
		throw new Error(`DCR registration failed: ${res.status} ${text}`);
	}

	const body = (await res.json()) as { client_id: string };
	if (!body.client_id) {
		throw new Error("DCR response missing client_id");
	}

	console.log(`  Client registered: ${body.client_id}`);
	return body.client_id;
}

function buildAuthUrl(
	clientId: string,
	pkce: { challenge: string },
	state: string,
): string {
	const params = new URLSearchParams({
		client_id: clientId,
		redirect_uri: REDIRECT_URI,
		response_type: "code",
		scope: "openid email offline_access",
		code_challenge: pkce.challenge,
		code_challenge_method: "S256",
		state,
	});
	return `${AUTH_URL}?${params}`;
}

async function exchangeCode(
	code: string,
	clientId: string,
	codeVerifier: string,
): Promise<{ access_token: string; refresh_token: string }> {
	const res = await fetch(TOKEN_URL, {
		method: "POST",
		headers: { "Content-Type": "application/x-www-form-urlencoded" },
		body: new URLSearchParams({
			grant_type: "authorization_code",
			code,
			redirect_uri: REDIRECT_URI,
			client_id: clientId,
			code_verifier: codeVerifier,
		}).toString(),
	});

	if (!res.ok) {
		const text = await res.text();
		throw new Error(`Token exchange failed: ${res.status} ${text}`);
	}

	return res.json() as Promise<{
		access_token: string;
		refresh_token: string;
	}>;
}

function waitForCallback(expectedState: string): Promise<string> {
	return new Promise((resolve, reject) => {
		const server = createServer((req, res) => {
			const url = new URL(req.url ?? "/", "http://localhost:3456");
			if (url.pathname !== "/callback") {
				res.writeHead(404);
				res.end("Not found");
				return;
			}

			const code = url.searchParams.get("code");
			const state = url.searchParams.get("state");
			const error = url.searchParams.get("error");

			if (error) {
				res.writeHead(400);
				res.end(`OAuth error: ${error}`);
				server.close();
				reject(new Error(`OAuth error: ${error}`));
				return;
			}

			if (!code || state !== expectedState) {
				res.writeHead(400);
				res.end("Invalid callback");
				server.close();
				reject(new Error("Invalid callback — missing code or state mismatch"));
				return;
			}

			res.writeHead(200, { "Content-Type": "text/html" });
			res.end("<h1>Success!</h1><p>You can close this tab.</p>");
			server.close();
			resolve(code);
		});

		server.listen(3456, () => {
			console.log("  Listening on http://localhost:3456/callback ...");
		});

		// Timeout after 5 minutes
		setTimeout(() => {
			server.close();
			reject(new Error("Timeout waiting for OAuth callback"));
		}, 300_000);
	});
}

function openBrowser(url: string): void {
	execFile("open", [url], (err) => {
		if (err) {
			console.error("  Could not open browser automatically. Open the URL above manually.");
		}
	});
}

async function main() {
	console.log("\nGranola MCP OAuth Setup for moltworker");
	console.log("=======================================\n");
	console.log("This script registers an OAuth client via DCR and runs");
	console.log("a PKCE authorization flow to obtain Granola API tokens.\n");

	// Step 1: Register client via DCR
	const clientId = await registerClient();

	// Step 2: Generate PKCE challenge
	const pkce = generatePKCE();

	// Step 3: Build authorize URL and start flow
	const state = `granola-${Date.now()}`;
	const authUrl = buildAuthUrl(clientId, pkce, state);

	console.log("\nOpening browser for Granola OAuth consent...");
	console.log("If the browser doesn't open, visit this URL manually:\n");
	console.log(authUrl);
	console.log("");

	openBrowser(authUrl);

	// Step 4: Wait for callback
	const code = await waitForCallback(state);
	console.log("  Authorization code received.");

	// Step 5: Exchange code for tokens
	console.log("  Exchanging code for tokens...");
	const tokens = await exchangeCode(code, clientId, pkce.verifier);

	if (!tokens.access_token) {
		throw new Error("No access_token returned from token exchange.");
	}

	// Step 6: Print results
	const accessPreview = tokens.access_token.slice(0, 20);
	const refreshPreview = tokens.refresh_token
		? tokens.refresh_token.slice(0, 20)
		: "(none)";

	console.log("\n=======================================");
	console.log("Granola OAuth setup complete!\n");
	console.log(`  Client ID:     ${clientId}`);
	console.log(`  Access Token:  ${accessPreview}...`);
	console.log(`  Refresh Token: ${refreshPreview}...`);
	console.log("\nRun these commands to store as Worker secrets:\n");
	console.log(
		`  wrangler secret put GRANOLA_CLIENT_ID    # paste: ${clientId}`,
	);
	console.log(
		`  wrangler secret put GRANOLA_OAUTH_TOKEN  # paste: ${tokens.access_token}`,
	);
	if (tokens.refresh_token) {
		console.log(
			`  wrangler secret put GRANOLA_REFRESH_TOKEN # paste: ${tokens.refresh_token}`,
		);
	} else {
		console.log(
			"\n  Note: No refresh_token was returned. The access token may be",
		);
		console.log(
			"  short-lived. Re-run this script when it expires.",
		);
	}
}

main().catch((err) => {
	console.error("FATAL:", err);
	process.exit(1);
});
