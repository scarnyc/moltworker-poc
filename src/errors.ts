export class EgressError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "EgressError";
	}
}

export class PolicyViolationError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "PolicyViolationError";
	}
}

export class AuthenticationError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "AuthenticationError";
	}
}
