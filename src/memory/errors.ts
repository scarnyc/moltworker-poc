/**
 * Memory module errors.
 */

export class MemoryQuotaError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "MemoryQuotaError";
	}
}

export class DuplicateEntryError extends Error {
	constructor(
		message: string,
		public readonly contentHash: string,
	) {
		super(message);
		this.name = "DuplicateEntryError";
	}
}
