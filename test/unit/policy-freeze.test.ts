import { describe, expect, it } from "vitest";
import { createPolicyFreezeMiddleware } from "../../src/middleware/policy-freeze";
import type { PolicyConfig } from "../../src/types";

describe("Policy Freeze", () => {
	it("should freeze policy config on first call", () => {
		const { getPolicy, freeze } = createPolicyFreezeMiddleware();
		const config: PolicyConfig = {
			networkPolicy: {
				allowedDomains: ["api.telegram.org"],
				deniedDomains: [],
				deniedPatterns: [],
			},
			confirmationPolicy: {
				alwaysConfirm: ["jira.createIssue"],
				neverConfirm: [],
			},
			credentialBindings: [],
			blockedCategories: ["filesystem_write"],
		};

		freeze(config);
		const frozen = getPolicy();

		expect(frozen).toBeTruthy();
		expect(Object.isFrozen(frozen)).toBe(true);
	});

	it("should reject mutation of frozen config", () => {
		const { freeze, getPolicy } = createPolicyFreezeMiddleware();
		freeze({
			networkPolicy: {
				allowedDomains: [],
				deniedDomains: [],
				deniedPatterns: [],
			},
			confirmationPolicy: { alwaysConfirm: [], neverConfirm: [] },
			credentialBindings: [],
			blockedCategories: [],
		});

		const policy = getPolicy();
		expect(policy).toBeTruthy();
		expect(() => {
			(policy as Record<string, unknown>).blockedCategories = ["hacked"];
		}).toThrow();
	});

	it("should return same config on subsequent calls", () => {
		const { freeze, getPolicy } = createPolicyFreezeMiddleware();
		const config: PolicyConfig = {
			networkPolicy: {
				allowedDomains: [],
				deniedDomains: [],
				deniedPatterns: [],
			},
			confirmationPolicy: { alwaysConfirm: [], neverConfirm: [] },
			credentialBindings: [],
			blockedCategories: [],
		};

		freeze(config);
		const first = getPolicy();

		freeze({
			networkPolicy: {
				allowedDomains: ["evil.com"],
				deniedDomains: [],
				deniedPatterns: [],
			},
			confirmationPolicy: { alwaysConfirm: [], neverConfirm: [] },
			credentialBindings: [],
			blockedCategories: ["everything"],
		});
		const second = getPolicy();

		expect(first).toBe(second);
	});
});
