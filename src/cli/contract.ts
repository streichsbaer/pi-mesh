import { DEFAULT_SESSION_SEARCH_LIMIT, DEFAULT_TRANSCRIPT_TURNS } from "../defaults.js";
import { DELIVERY_MODES, THINKING_LEVELS } from "../types.js";

export type CliOptionKind = "boolean" | "value";

export interface CliOptionDefinition {
	kind: CliOptionKind;
	value?: string;
	description: string;
}

export interface CliCommandDefinition {
	path: string[];
	summary: string;
	usage: string;
	argumentCount?: { min: number; max?: number };
	defaultSubcommand?: string;
	commands?: Array<[string, string]>;
	arguments?: Array<[string, string]>;
	options?: string[];
	output?: string[];
	examples?: string[];
}

export const CLI_OPTIONS: Record<string, CliOptionDefinition> = {
	"attach": { kind: "boolean", description: "Open the spawned session in an interactive Pi TUI" },
	"broadcast": { kind: "boolean", description: "Broadcast to matching managed sessions, excluding the current session" },
	"delete-file": { kind: "boolean", description: "Also delete the underlying Pi JSONL session file" },
	"delivery": { kind: "value", value: "mode", description: `Delivery mode: ${DELIVERY_MODES.join(", ")}` },
	"folder": { kind: "value", value: "dir", description: "Filter sessions or select the working folder" },
	"force": { kind: "boolean", description: "Skip confirmation when deleting the underlying session file" },
	"help": { kind: "boolean", description: "Show help" },
	"include-unauthenticated": { kind: "boolean", description: "Include known models without configured authentication" },
	"include-unmanaged": { kind: "boolean", description: "Also search recent unmanaged Pi sessions" },
	"json": { kind: "boolean", description: "Print machine-readable JSON" },
	"label": { kind: "value", value: "label", description: "Filter or assign a label; repeatable" },
	"labels": { kind: "value", value: "labels", description: "Filter or assign comma-separated labels" },
	"last": { kind: "value", value: "count", description: `Number of recent transcript turns to show (default: ${DEFAULT_TRANSCRIPT_TURNS})` },
	"limit": { kind: "value", value: "count", description: `Maximum unmanaged search results (default: ${DEFAULT_SESSION_SEARCH_LIMIT})` },
	"message": { kind: "value", value: "text", description: "Message text supplied as an option" },
	"model": { kind: "value", value: "ref", description: "Select a model, optionally as model:thinking" },
	"name": { kind: "value", value: "name", description: "Filter sessions or assign a managed-session name" },
	"new": { kind: "boolean", description: "Create a new interactive session instead of resuming by name" },
	"prompt": { kind: "value", value: "text", description: "Initial prompt for a spawned or interactive session" },
	"provider": { kind: "value", value: "name", description: "Select the provider for --model" },
	"scoped": { kind: "boolean", description: "Show only models enabled in the Pi settings scope" },
	"show-tools": { kind: "boolean", description: "Show transcript tool calls instead of only final responses" },
	"stream": { kind: "boolean", description: "Stream headless turn output to the terminal" },
	"thinking": { kind: "value", value: "level", description: `Set thinking: ${THINKING_LEVELS.join(", ")}` },
	"verbose": { kind: "boolean", description: "Include session files, sockets, timestamps, and errors" },
	"version": { kind: "boolean", description: "Print package version" },
};

export const SESSION_SELECTOR_OPTIONS = ["folder", "name", "label", "labels"] as const;
const modelOptions = ["provider", "model", "thinking"];

export const COMMAND_DEFINITIONS: CliCommandDefinition[] = [
	{
		path: [],
		summary: "Coordinate local Pi sessions from the command line.",
		usage: "pi-mesh <command> [options]",
		commands: [
			["setup skill", "Install or refresh the bundled Agent Skill"],
			["sessions", "List, search, and delete sessions"],
			["transcript", "Show recent messages for a session ID"],
			["state", "Show state for a session ID"],
			["spawn", "Create a sleeping/headless managed session"],
			["run", "Start or resume an interactive Pi TUI session"],
			["attach", "Attach an exact raw Pi session ID or JSONL path"],
			["send", "Send work to a managed session ID"],
			["models", "Inspect Pi-configured models"],
			["version", "Print package version"],
		],
		options: ["help", "version"],
		output: [
			"Exit code 0 indicates success, 1 an operational failure, and 2 invalid or ambiguous input.",
			"Commands using --json also emit structured JSON errors on stderr.",
		],
		examples: [
			"pi-mesh sessions list --label demo-ws",
			"pi-mesh sessions search auth --include-unmanaged",
			"pi-mesh transcript session-d8da4026d92b --last 3",
			"pi-mesh send session-d8da4026d92b \"Check the failing tests\" --stream",
		],
	},
	{
		path: ["setup"],
		summary: "Install pi-mesh integration files.",
		usage: "pi-mesh setup <command>",
		commands: [["skill", "Install or refresh the bundled Agent Skill"]],
		options: ["help"],
	},
	{
		path: ["setup", "skill"],
		summary: "Install or refresh the bundled pi-mesh Agent Skill.",
		usage: "pi-mesh setup skill [--folder <skills-root>]",
		argumentCount: { min: 0, max: 0 },
		options: ["folder", "help"],
		output: ["Prints every skill directory that was installed or refreshed."],
		examples: ["pi-mesh setup skill", "pi-mesh setup skill --folder ~/.custom/skills"],
	},
	{
		path: ["sessions"],
		summary: "Discover and manage sessions.",
		usage: "pi-mesh sessions <command> [options]",
		defaultSubcommand: "list",
		commands: [
			["list", "List managed pi-mesh sessions (default)"],
			["search", "Search managed sessions and, explicitly, unmanaged Pi sessions"],
			["delete", "Remove a managed session from the registry"],
		],
		options: ["help"],
	},
	{
		path: ["sessions", "list"],
		summary: "List managed pi-mesh sessions. This command never scans unmanaged Pi sessions.",
		usage: "pi-mesh sessions list [filters] [--verbose] [--json]",
		argumentCount: { min: 0, max: 0 },
		options: [...SESSION_SELECTOR_OPTIONS, "verbose", "json", "help"],
		output: [
			"Plain output starts with the result count and shows ID, name, kind, status, folder, and labels.",
			"--verbose also shows session file, socket, timestamps, and errors. --json returns complete records.",
		],
		examples: ["pi-mesh sessions list", "pi-mesh sessions list --label demo-ws", "pi-mesh sessions list --label demo-ws --json"],
	},
	{
		path: ["sessions", "search"],
		summary: "Search managed sessions. Add --include-unmanaged only when raw Pi discovery is intended.",
		usage: "pi-mesh sessions search <query> [--include-unmanaged] [--limit <count>] [--json]",
		argumentCount: { min: 1 },
		arguments: [["query", "Text matched against managed session metadata"]],
		options: ["folder", "include-unmanaged", "limit", "verbose", "json", "help"],
		output: [
			"Shows separate managed and unmanaged result counts and stable IDs for follow-up commands.",
			"Unmanaged results are returned only with --include-unmanaged.",
		],
		examples: ["pi-mesh sessions search auth", "pi-mesh sessions search auth --include-unmanaged"],
	},
	{
		path: ["sessions", "delete"],
		summary: "Remove one exact managed session ID from the registry.",
		usage: "pi-mesh sessions delete <managed-session-id> [--delete-file] [--force] [--json]",
		argumentCount: { min: 1, max: 1 },
		arguments: [["managed-session-id", "Exact ID returned by sessions list or sessions search"]],
		options: ["delete-file", "force", "json", "help"],
		output: ["Keeps the Pi JSONL file by default and reports what was removed."],
		examples: ["pi-mesh sessions delete session-d8da4026d92b", "pi-mesh sessions delete session-d8da4026d92b --delete-file"],
	},
	{
		path: ["models"],
		summary: "Inspect Pi-configured models.",
		usage: "pi-mesh models list [query] [options]",
		defaultSubcommand: "list",
		commands: [["list", "List configured models (default)"]],
		options: ["help"],
	},
	{
		path: ["models", "list"],
		summary: "List Pi-configured models for a folder/settings scope.",
		usage: "pi-mesh models list [query] [--folder <dir>] [--scoped] [--include-unauthenticated] [--json]",
		argumentCount: { min: 0 },
		arguments: [["query", "Optional model search text"]],
		options: ["folder", "scoped", "include-unauthenticated", "json", "help"],
		examples: ["pi-mesh models list sonnet --scoped", "pi-mesh models list --include-unauthenticated"],
	},
	{
		path: ["transcript"],
		summary: "Show recent turns for one exact managed or raw Pi session ID, or a JSONL path.",
		usage: "pi-mesh transcript <session-id-or-path> [--last <count>] [--show-tools] [--json]",
		argumentCount: { min: 1, max: 1 },
		arguments: [["session-id-or-path", "Exact managed ID, raw Pi ID, or JSONL path"]],
		options: ["last", "show-tools", "json", "help"],
		output: ["Shows the selected turns and final assistant response; tool details are hidden unless --show-tools is used."],
		examples: ["pi-mesh transcript session-d8da4026d92b --last 3", "pi-mesh transcript <raw-pi-session-id> --last 1 --show-tools"],
	},
	{
		path: ["state"],
		summary: "Show state for one exact managed or raw Pi session ID, or a JSONL path.",
		usage: "pi-mesh state <session-id-or-path> [--json]",
		argumentCount: { min: 1, max: 1 },
		arguments: [["session-id-or-path", "Exact managed ID, raw Pi ID, or JSONL path"]],
		options: ["json", "help"],
		output: ["Shows identity, folder, managed status, turn/tool/failure counts, and the latest turn summary."],
		examples: ["pi-mesh state session-d8da4026d92b", "pi-mesh state <raw-pi-session-id> --json"],
	},
	{
		path: ["spawn"],
		summary: "Create a sleeping/headless managed session.",
		usage: "pi-mesh spawn [--name <name>] [--folder <dir>] [--label <label>] [--prompt <text>] [options]",
		argumentCount: { min: 0 },
		options: ["folder", "name", "label", "labels", "prompt", "attach", "stream", ...modelOptions, "json", "help"],
		output: ["Prints the new managed session ID. The session sleeps unless --attach opens a TUI."],
		examples: ["pi-mesh spawn --name worker-api --folder ./api", "pi-mesh spawn --name worker-api --prompt \"Inspect the auth tests\" --stream"],
	},
	{
		path: ["run"],
		summary: "Start or resume an interactive Pi TUI session.",
		usage: "pi-mesh run [--name <name>] [--folder <dir>] [--label <label>] [--new] [options]",
		argumentCount: { min: 0 },
		options: ["folder", "name", "label", "labels", "prompt", "new", ...modelOptions, "help"],
		examples: ["pi-mesh run --name coordinator --folder .", "pi-mesh run --name coordinator --folder . --new"],
	},
	{
		path: ["attach"],
		summary: "Attach an exact raw Pi session ID or JSONL path and register it with pi-mesh.",
		usage: "pi-mesh attach <raw-session-id-or-path> [--name <name>] [--label <label>] [options]",
		argumentCount: { min: 1, max: 1 },
		arguments: [["raw-session-id-or-path", "Exact raw Pi session ID or JSONL path returned by session search"]],
		options: ["folder", "name", "label", "labels", ...modelOptions, "help"],
		examples: ["pi-mesh attach <raw-pi-session-id> --name imported", "pi-mesh attach /path/to/session.jsonl --label imported"],
	},
	{
		path: ["send"],
		summary: "Send work to one exact managed session ID, or explicitly broadcast with selectors.",
		usage: "pi-mesh send <managed-session-id> <message> [options]\npi-mesh send --label <label> --broadcast --message <text> [options]",
		arguments: [
			["managed-session-id", "Exact managed ID returned by sessions list or sessions search"],
			["message", "Prompt to deliver"],
		],
		argumentCount: { min: 0 },
		options: [...SESSION_SELECTOR_OPTIONS, "message", "broadcast", "delivery", ...modelOptions, "stream", "json", "help"],
		output: ["Reports the exact managed session IDs that received the message."],
		examples: ["pi-mesh send session-d8da4026d92b \"Inspect the failing tests\"", "pi-mesh send --label demo-ws --broadcast --message \"Report status\""],
	},
	{
		path: ["version"],
		summary: "Print the installed pi-mesh package version.",
		usage: "pi-mesh version [--json]",
		argumentCount: { min: 0, max: 0 },
		options: ["json", "help"],
	},
];

function pageKey(path: string[]): string {
	return path.join(" ");
}

const definitionsByKey = new Map(COMMAND_DEFINITIONS.map((definition) => [pageKey(definition.path), definition]));

export function resolveCommandDefinition(positionals: string[], defaultSubcommands = true): CliCommandDefinition | undefined {
	const commandPath = positionals[0] === "help" ? positionals.slice(1) : positionals;
	if (!commandPath.length) return definitionsByKey.get("");
	const group = definitionsByKey.get(commandPath[0]);
	if (!group) return undefined;
	if (!group.commands?.length) return group;
	if (commandPath.length >= 2) return definitionsByKey.get(pageKey(commandPath.slice(0, 2)));
	if (defaultSubcommands && group.defaultSubcommand) {
		return definitionsByKey.get(pageKey([...group.path, group.defaultSubcommand]));
	}
	return group;
}

export function commandArguments(positionals: string[], definition: CliCommandDefinition): string[] {
	return positionals.slice(Math.min(definition.path.length, positionals.length));
}

export function commandUsage(path: string[]): string {
	const definition = definitionsByKey.get(pageKey(path));
	if (!definition) throw new Error(`Missing CLI command contract for ${path.join(" ")}`);
	return definition.usage;
}
