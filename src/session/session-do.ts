// Placeholder — full implementation in Task 4
import { DurableObject } from "cloudflare:workers";

export class SessionDO extends DurableObject {
	async fetch(request: Request): Promise<Response> {
		return new Response(JSON.stringify({ error: "not implemented" }), { status: 501 });
	}
}
