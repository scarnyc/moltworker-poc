import { describe, expect, it } from "vitest";
import { SpanAttr } from "../../src/observability/attributes";
import { withSpan } from "../../src/observability/tracer";

describe("OTel Tracing", () => {
	describe("withSpan", () => {
		it("executes the wrapped function and returns its result", async () => {
			const result = await withSpan("test.span", { key: "value" }, async () => {
				return "hello";
			});
			expect(result).toBe("hello");
		});

		it("propagates errors from the wrapped function", async () => {
			await expect(
				withSpan("test.error", {}, async () => {
					throw new Error("boom");
				}),
			).rejects.toThrow("boom");
		});

		it("passes span to the callback for dynamic attributes", async () => {
			let spanReceived = false;
			await withSpan("test.span_arg", {}, async (span) => {
				spanReceived = span !== null && span !== undefined;
				span.setAttribute("dynamic.attr", 42);
				return "ok";
			});
			expect(spanReceived).toBe(true);
		});
	});

	describe("SpanAttr", () => {
		it("has unique values — no duplicate attribute keys", () => {
			const values = Object.values(SpanAttr);
			const unique = new Set(values);
			expect(unique.size).toBe(values.length);
		});

		it("does not contain credential-like patterns in attribute keys", () => {
			const values = Object.values(SpanAttr);
			for (const v of values) {
				// "tokens" (plural = count metric) is fine; "token" (singular = credential) is not
				expect(v).not.toMatch(/secret|password|(?<!_)token(?!s)|\.key|credential/i);
			}
		});

		it("all attribute keys use dotted namespace convention", () => {
			const values = Object.values(SpanAttr);
			for (const v of values) {
				expect(v).toMatch(/^[a-z]+\.[a-z_]+(\.[a-z_]+)*$/);
			}
		});
	});
});
