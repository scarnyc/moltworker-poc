#!/usr/bin/env npx tsx
/**
 * Google OAuth Token Exchange — one-time local script.
 *
 * Runs two OAuth consent flows to obtain refresh tokens:
 * 1. Read-only token (Gmail, Calendar, Drive, Docs readonly)
 * 2. Full-scope token (adds Gmail send, Calendar write, Docs write)
 *
 * Usage:
 *   npx tsx scripts/google-oauth-setup.ts
 *
 * Prerequisites:
 *   1. Create OAuth 2.0 Client ID in Google Cloud Console (Web application)
 *   2. Add redirect URI: http://localhost:3456/callback
 *   3. Enable APIs: Gmail, Calendar, Drive, Docs
 *   4. Set env vars: GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET
 *      (or pass via envchain: envchain moltworker npx tsx scripts/google-oauth-setup.ts)
 */

import { createServer } from "node:http";
import { createInterface } from "node:readline";
import { URL } from "node:url";

const REDIRECT_URI = "http://localhost:3456/callback";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";

function prompt(question: string): Promise<string> {
	const rl = createInterface({ input: process.stdin, output: process.stderr });
	return new Promise((resolve) => {
		rl.question(question, (answer) => {
			rl.close();
			resolve(answer.trim());
		});
	});
}

async function getCredential(name: string): Promise<string> {
	const fromEnv = process.env[name];
	if (fromEnv) return fromEnv;
	const val = await prompt(`${name}: `);
	if (!val) {
		console.error(`ERROR: ${name} is required.`);
		process.exit(1);
	}
	return val;
}

let CLIENT_ID = "";
let CLIENT_SECRET = "";

const READONLY_SCOPES = [
	"https://www.googleapis.com/auth/gmail.readonly",
	"https://www.googleapis.com/auth/calendar.readonly",
	"https://www.googleapis.com/auth/calendar.events.readonly",
	"https://www.googleapis.com/auth/drive.readonly",
	"https://www.googleapis.com/auth/documents.readonly",
];

const FULL_SCOPES = [
	...READONLY_SCOPES,
	"https://www.googleapis.com/auth/gmail.send",
	"https://www.googleapis.com/auth/calendar.events",
	"https://www.googleapis.com/auth/documents",
];

function buildAuthUrl(scopes: string[], state: string): string {
	const params = new URLSearchParams({
		client_id: CLIENT_ID,
		redirect_uri: REDIRECT_URI,
		response_type: "code",
		scope: scopes.join(" "),
		access_type: "offline",
		prompt: "consent",
		state,
	});
	return `${AUTH_URL}?${params}`;
}

async function exchangeCode(
	code: string,
): Promise<{ refresh_token: string; access_token: string }> {
	const res = await fetch(TOKEN_URL, {
		method: "POST",
		headers: { "Content-Type": "application/x-www-form-urlencoded" },
		body: new URLSearchParams({
			client_id: CLIENT_ID,
			client_secret: CLIENT_SECRET,
			code,
			grant_type: "authorization_code",
			redirect_uri: REDIRECT_URI,
		}).toString(),
	});

	if (!res.ok) {
		const text = await res.text();
		throw new Error(`Token exchange failed: ${res.status} ${text}`);
	}

	return res.json() as Promise<{ refresh_token: string; access_token: string }>;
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

async function runFlow(label: string, scopes: string[]): Promise<string> {
	const state = `${label}-${Date.now()}`;
	const authUrl = buildAuthUrl(scopes, state);

	console.log(`\n--- ${label} ---`);
	console.log("Open this URL in your browser:\n");
	console.log(authUrl);
	console.log("");

	const code = await waitForCallback(state);
	const tokens = await exchangeCode(code);

	if (!tokens.refresh_token) {
		throw new Error(`No refresh_token returned for ${label}. Re-run with prompt=consent.`);
	}

	return tokens.refresh_token;
}

async function main() {
	CLIENT_ID = await getCredential("GOOGLE_CLIENT_ID");
	CLIENT_SECRET = await getCredential("GOOGLE_CLIENT_SECRET");

	console.log("\nGoogle OAuth Setup for moltworker");
	console.log("==================================\n");
	console.log("This script runs two consent flows to obtain refresh tokens.");
	console.log("Each flow opens a browser tab for Google OAuth consent.\n");

	const readonlyToken = await runFlow("READ-ONLY", READONLY_SCOPES);
	console.log("\n  Read-only refresh token obtained.");

	const fullToken = await runFlow("FULL-SCOPE", FULL_SCOPES);
	console.log("\n  Full-scope refresh token obtained.");

	console.log("\n==================================");
	console.log("Set these as Worker secrets:\n");
	console.log("  wrangler secret put GOOGLE_REFRESH_TOKEN_READONLY");
	console.log(`  # Paste: ${readonlyToken}\n`);
	console.log("  wrangler secret put GOOGLE_FULL_SCOPE_REFRESH_TOKEN");
	console.log(`  # Paste: ${fullToken}\n`);
	console.log("Also set (from Google Cloud Console):");
	console.log("  wrangler secret put GOOGLE_CLIENT_ID");
	console.log("  wrangler secret put GOOGLE_CLIENT_SECRET");
}

main().catch((err) => {
	console.error("FATAL:", err);
	process.exit(1);
});
