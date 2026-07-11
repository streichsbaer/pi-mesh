import { describe, expect, it } from "vitest";
import { getDelivery, getModelSelection } from "../src/cli/context.js";
import { UsageError } from "../src/cli/errors.js";
import { getNumber, getString, parseArgs, validateInvocation } from "../src/cli/parser.js";

describe("CLI parser", () => {
	it("accepts option values beginning with a single dash", () => {
		const parsed = parseArgs(["spawn", "--name", "worker", "--prompt", "- fix the auth test"]);
		expect(getString(parsed, "prompt")).toBe("- fix the auth test");
	});

	it("reports typed usage errors for malformed options", () => {
		expect(() => parseArgs(["sessions", "list", "--json=false"])).toThrow(UsageError);
		expect(() => parseArgs(["spawn", "--prompt", "--json"])).toThrow("--prompt requires a value");
		expect(() => parseArgs(["spawn", "--model="])).toThrow(UsageError);
		expect(() => getNumber(parseArgs(["sessions", "search", "x", "--limit", "1.5"]), "limit", 25)).toThrow(UsageError);
	});

	it("uses typed errors for semantic option validation", () => {
		expect(() => getModelSelection(parseArgs(["spawn", "--model", " "]))).toThrow(UsageError);
		expect(() => getModelSelection(parseArgs(["spawn", "--provider", "anthropic"]))).toThrow(UsageError);
		expect(() => getDelivery(parseArgs(["send", "session-id", "hello", "--delivery", "later"]))).toThrow(UsageError);
	});

	it("derives option and arity validation from the command contract", () => {
		expect(() => validateInvocation(parseArgs(["sessions", "list", "unexpected"]))).toThrow("Usage: pi-mesh sessions list");
		expect(() => validateInvocation(parseArgs(["state", "one", "two"]))).toThrow("Usage: pi-mesh state");
		expect(() => validateInvocation(parseArgs(["sessions", "delete"]))).toThrow("Usage: pi-mesh sessions delete");
		expect(() => validateInvocation(parseArgs(["sessions", "list", "--broadcast"]))).toThrow("Unknown option --broadcast");
	});
});
