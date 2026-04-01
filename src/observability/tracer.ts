import { type Span, SpanStatusCode, trace } from "@opentelemetry/api";

const tracer = trace.getTracer("moltworker", "1.0.0");

/**
 * Run an async function inside an OTel span. Auto-sets status and catches errors.
 * Context propagation is automatic when instrument() has set up a root span —
 * child spans nest under the active parent.
 *
 * When no TracerProvider is registered (tests, OTel not configured), the OTel API
 * returns a no-op tracer — withSpan still calls fn() with minimal overhead (no export).
 */
export async function withSpan<T>(
	name: string,
	attributes: Record<string, string | number | boolean>,
	fn: (span: Span) => Promise<T>,
): Promise<T> {
	return tracer.startActiveSpan(name, { attributes }, async (span) => {
		try {
			const result = await fn(span);
			span.setStatus({ code: SpanStatusCode.OK });
			return result;
		} catch (err) {
			span.recordException(err instanceof Error ? err : new Error(String(err)));
			span.setStatus({
				code: SpanStatusCode.ERROR,
				message: err instanceof Error ? err.message : String(err),
			});
			throw err;
		} finally {
			span.end();
		}
	});
}
