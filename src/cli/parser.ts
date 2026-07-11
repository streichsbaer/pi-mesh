import { CLI_OPTIONS, commandArguments, resolveCommandDefinition } from "./contract.js";
import { UsageError } from "./errors.js";

export type OptionValue = string | boolean | Array<string | boolean>;

export interface ParsedArgs {
	positionals: string[];
	options: Map<string, OptionValue>;
}

function setOption(options: Map<string, OptionValue>, name: string, value: string | boolean): void {
	const existing = options.get(name);
	if (existing === undefined) options.set(name, value);
	else if (Array.isArray(existing)) existing.push(value);
	else options.set(name, [existing, value]);
}

export function parseArgs(argv: string[]): ParsedArgs {
	const positionals: string[] = [];
	const options = new Map<string, OptionValue>();

	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i];
		if (arg === "--") {
			positionals.push(...argv.slice(i + 1));
			break;
		}
		if (arg === "-h") {
			setOption(options, "help", true);
			continue;
		}
		if (!arg.startsWith("--")) {
			if (arg.startsWith("-") && arg !== "-") {
				throw new UsageError(`Unknown option ${arg}. Use -- before positional values that start with a dash.`);
			}
			positionals.push(arg);
			continue;
		}

		const eq = arg.indexOf("=");
		const name = arg.slice(2, eq >= 0 ? eq : undefined);
		const definition = CLI_OPTIONS[name];
		if (!definition) throw new UsageError(`Unknown option --${name}. Run pi-mesh --help for usage.`);
		if (definition.kind === "boolean") {
			if (eq >= 0) throw new UsageError(`--${name} does not take a value.`);
			setOption(options, name, true);
			continue;
		}

		const inlineValue = eq >= 0 ? arg.slice(eq + 1) : undefined;
		if (inlineValue !== undefined) {
			if (!inlineValue) throw new UsageError(`--${name} requires a value.`);
			setOption(options, name, inlineValue);
			continue;
		}

		const next = argv[i + 1];
		if (!next || next === "-h" || next.startsWith("--")) {
			throw new UsageError(`--${name} requires a value. Use --${name}=<value> when the value starts with --.`);
		}
		setOption(options, name, next);
		i += 1;
	}

	return { positionals, options };
}

export function validateInvocation(args: ParsedArgs): void {
	const definition = resolveCommandDefinition(args.positionals, true);
	if (!definition) throw new UsageError(`Unknown command: ${args.positionals.slice(0, 2).join(" ")}`);
	const allowed = new Set(definition.options ?? []);
	for (const name of args.options.keys()) {
		if (!allowed.has(name)) {
			throw new UsageError(`Unknown option --${name} for ${definition.usage.split("\n")[0]}. Run with --help for usage.`);
		}
	}
	if (!definition.argumentCount) return;
	const supplied = commandArguments(args.positionals, definition).length;
	const { min, max } = definition.argumentCount;
	if (supplied < min || (max !== undefined && supplied > max)) throw new UsageError(`Usage: ${definition.usage}`);
}

export function getString(args: ParsedArgs, name: string, fallback?: string): string | undefined {
	const value = args.options.get(name);
	if (typeof value === "string") return value;
	if (Array.isArray(value)) return [...value].reverse().find((item): item is string => typeof item === "string") ?? fallback;
	return fallback;
}

export function getStrings(args: ParsedArgs, name: string): string[] {
	const value = args.options.get(name);
	const values = Array.isArray(value) ? value : value === undefined ? [] : [value];
	return values.filter((item): item is string => typeof item === "string");
}

export function getRequiredString(args: ParsedArgs, name: string): string | undefined {
	const value = args.options.get(name);
	if (typeof value === "string") return value;
	if (Array.isArray(value)) return [...value].reverse().find((item): item is string => typeof item === "string");
	return undefined;
}

export function getBool(args: ParsedArgs, name: string): boolean {
	const value = args.options.get(name);
	return value === true || (Array.isArray(value) && value.includes(true));
}

export function getNumber(args: ParsedArgs, name: string, fallback: number): number {
	const raw = getString(args, name);
	if (raw === undefined) return fallback;
	const value = Number(raw);
	if (!Number.isInteger(value) || value < 0) throw new UsageError(`--${name} must be a non-negative integer.`);
	return value;
}
