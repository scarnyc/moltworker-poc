import { describe, expect, it } from "vitest";
import { getCurrentDatetime } from "../../src/tools/datetime";

describe("get_current_datetime tool", () => {
	it("returns all required fields", async () => {
		const result = await getCurrentDatetime({}, undefined);
		expect(result.isError).toBeUndefined();
		const parsed = JSON.parse(result.content);
		expect(parsed).toHaveProperty("date");
		expect(parsed).toHaveProperty("time");
		expect(parsed).toHaveProperty("timezone");
		expect(parsed).toHaveProperty("dayOfWeek");
		expect(parsed).toHaveProperty("iso8601");
		expect(parsed).toHaveProperty("utcOffset");
		expect(parsed).toHaveProperty("epoch");
	});

	it("defaults to America/New_York timezone", async () => {
		const result = await getCurrentDatetime({}, undefined);
		const parsed = JSON.parse(result.content);
		expect(parsed.timezone).toBe("America/New_York");
	});

	it("accepts timezone override (UTC)", async () => {
		const result = await getCurrentDatetime({ timezone: "UTC" }, undefined);
		const parsed = JSON.parse(result.content);
		expect(parsed.timezone).toBe("UTC");
		expect(parsed.utcOffset).toBe("+00:00");
	});

	it("accepts timezone override (America/Los_Angeles)", async () => {
		const result = await getCurrentDatetime({ timezone: "America/Los_Angeles" }, undefined);
		const parsed = JSON.parse(result.content);
		expect(parsed.timezone).toBe("America/Los_Angeles");
	});

	it("returns date in YYYY-MM-DD format", async () => {
		const result = await getCurrentDatetime({}, undefined);
		const parsed = JSON.parse(result.content);
		expect(parsed.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
	});

	it("returns time in HH:MM:SS format", async () => {
		const result = await getCurrentDatetime({}, undefined);
		const parsed = JSON.parse(result.content);
		expect(parsed.time).toMatch(/^\d{2}:\d{2}:\d{2}$/);
	});

	it("returns ISO 8601 with UTC offset (not Z)", async () => {
		const result = await getCurrentDatetime({}, undefined);
		const parsed = JSON.parse(result.content);
		expect(parsed.iso8601).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}$/);
		expect(parsed.iso8601).not.toContain("Z");
	});

	it("returns a valid day of week", async () => {
		const result = await getCurrentDatetime({}, undefined);
		const parsed = JSON.parse(result.content);
		const validDays = [
			"Sunday",
			"Monday",
			"Tuesday",
			"Wednesday",
			"Thursday",
			"Friday",
			"Saturday",
		];
		expect(validDays).toContain(parsed.dayOfWeek);
	});

	it("returns a reasonable epoch timestamp", async () => {
		const result = await getCurrentDatetime({}, undefined);
		const parsed = JSON.parse(result.content);
		expect(parsed.epoch).toBeGreaterThan(1700000000); // post-2023
		expect(parsed.epoch).toBeLessThan(2000000000); // pre-2033
	});

	it("returns error for invalid timezone", async () => {
		const result = await getCurrentDatetime({ timezone: "Not/A/Real/Zone" }, undefined);
		expect(result.isError).toBe(true);
		expect(result.content).toContain("Invalid timezone");
		expect(result.content).toContain("Not/A/Real/Zone");
	});

	it("date components match ISO 8601 output", async () => {
		const result = await getCurrentDatetime({ timezone: "UTC" }, undefined);
		const parsed = JSON.parse(result.content);
		expect(parsed.iso8601).toBe(`${parsed.date}T${parsed.time}${parsed.utcOffset}`);
	});
});
