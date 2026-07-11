#!/usr/bin/env node
import { cmdModels, cmdSetup, cmdVersion } from "./cli/commands/admin.js";
import { cmdAttach, cmdRun, cmdSpawn } from "./cli/commands/lifecycle.js";
import { cmdSend } from "./cli/commands/send.js";
import { cmdSessions, cmdState, cmdTranscript } from "./cli/commands/sessions.js";
import { reportCliError, requestsJsonOutput, UsageError } from "./cli/errors.js";
import { printCliHelp } from "./cli/help.js";
import { getBool, parseArgs, validateInvocation } from "./cli/parser.js";

async function main(argv: string[]): Promise<void> {
	const parsed = parseArgs(argv);
	const command = parsed.positionals[0];
	if (getBool(parsed, "version")) return cmdVersion(getBool(parsed, "json"));
	if (!command || command === "help" || getBool(parsed, "help")) return printCliHelp(parsed.positionals);
	validateInvocation(parsed);

	if (command === "version") return cmdVersion(getBool(parsed, "json"));
	if (command === "setup") return cmdSetup(parsed);
	if (command === "sessions") return cmdSessions(parsed);
	if (command === "models") return cmdModels(parsed);
	if (command === "transcript") return cmdTranscript(parsed);
	if (command === "state") return cmdState(parsed);
	if (command === "spawn") return cmdSpawn(parsed);
	if (command === "run") return cmdRun(parsed);
	if (command === "attach") return cmdAttach(parsed);
	if (command === "send") return cmdSend(parsed);

	throw new UsageError(`Unknown command: ${command}`);
}

const argv = process.argv.slice(2);
main(argv).catch((error) => reportCliError(error, requestsJsonOutput(argv)));
