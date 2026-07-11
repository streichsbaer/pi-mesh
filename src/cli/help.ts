import { CLI_OPTIONS, resolveCommandDefinition } from "./contract.js";
import { UsageError } from "./errors.js";

function printRows(rows: Array<[string, string]>, indent = "  "): void {
	const width = Math.max(...rows.map(([left]) => left.length), 0);
	for (const [left, right] of rows) console.log(`${indent}${left.padEnd(width)}  ${right}`);
}

export function printCliHelp(positionals: string[]): void {
	const requested = positionals[0] === "help" ? positionals.slice(1) : positionals;
	const definition = resolveCommandDefinition(requested, false);
	if (!definition) throw new UsageError(`Unknown help topic: ${requested.join(" ")}`);

	console.log(definition.path.length ? `pi-mesh ${definition.path.join(" ")}` : "pi-mesh");
	console.log("");
	console.log(definition.summary);
	console.log("");
	console.log("Usage:");
	for (const line of definition.usage.split("\n")) console.log(`  ${line}`);
	if (definition.commands?.length) {
		console.log("");
		console.log("Commands:");
		printRows(definition.commands);
	}
	if (definition.arguments?.length) {
		console.log("");
		console.log("Arguments:");
		printRows(definition.arguments);
	}
	if (definition.options?.length) {
		console.log("");
		console.log("Options:");
		printRows(definition.options.map((name) => {
			const option = CLI_OPTIONS[name];
			const syntax = `--${name}${option.value ? ` <${option.value}>` : ""}`;
			return [name === "help" ? `-h, ${syntax}` : syntax, option.description];
		}));
	}
	if (definition.output?.length) {
		console.log("");
		console.log("Output:");
		for (const line of definition.output) console.log(`  ${line}`);
	}
	if (definition.examples?.length) {
		console.log("");
		console.log("Examples:");
		for (const example of definition.examples) console.log(`  ${example}`);
	}
}
