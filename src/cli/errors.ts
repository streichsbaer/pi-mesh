export type CliErrorCode =
	| "INVALID_ARGUMENT"
	| "AMBIGUOUS_INPUT"
	| "SESSION_NOT_FOUND"
	| "SESSION_ACTIVE"
	| "COMMAND_FAILED";

export class CliError extends Error {
	constructor(
		message: string,
		readonly code: CliErrorCode,
		readonly exitCode: 1 | 2,
		readonly details?: unknown,
	) {
		super(message);
		this.name = new.target.name;
	}
}

export class UsageError extends CliError {
	constructor(message: string, details?: unknown) {
		super(message, "INVALID_ARGUMENT", 2, details);
	}
}

export class AmbiguousInputError extends CliError {
	constructor(message: string, details?: unknown) {
		super(message, "AMBIGUOUS_INPUT", 2, details);
	}
}

export class SessionNotFoundError extends CliError {
	constructor(message: string, details?: unknown) {
		super(message, "SESSION_NOT_FOUND", 1, details);
	}
}

export class SessionActiveError extends CliError {
	constructor(message: string, details?: unknown) {
		super(message, "SESSION_ACTIVE", 1, details);
	}
}

export interface NormalizedCliError {
	code: CliErrorCode;
	exitCode: 1 | 2;
	message: string;
	details?: unknown;
}

export function normalizeCliError(error: unknown): NormalizedCliError {
	if (error instanceof CliError) {
		return { code: error.code, exitCode: error.exitCode, message: error.message, details: error.details };
	}
	const message = error instanceof Error ? error.message : String(error);
	return { code: "COMMAND_FAILED", exitCode: 1, message };
}

export function requestsJsonOutput(argv: string[]): boolean {
	for (const arg of argv) {
		if (arg === "--") return false;
		if (arg === "--json") return true;
	}
	return false;
}

export function reportCliError(error: unknown, asJson: boolean): never {
	const normalized = normalizeCliError(error);
	if (asJson) {
		console.error(JSON.stringify({
			ok: false,
			error: {
				code: normalized.code,
				message: normalized.message,
				...(normalized.details === undefined ? {} : { details: normalized.details }),
			},
		}, null, 2));
	} else {
		console.error(normalized.message);
		if (normalized.details !== undefined) console.error(JSON.stringify(normalized.details, null, 2));
	}
	process.exit(normalized.exitCode);
}
