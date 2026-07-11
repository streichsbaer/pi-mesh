import { promises as fs } from "node:fs";
import { createInterface } from "node:readline/promises";
import { DEFAULT_SESSION_SEARCH_LIMIT, DEFAULT_TRANSCRIPT_TURNS } from "../../defaults.js";
import { exists, compactWhitespace, formatTimestamp, truncate } from "../../utils.js";
import {
	loadSessionData,
	loadSessionDataForSession,
	renderToolLine,
	resolveExactSessionSpec,
	searchSessions,
	tail,
} from "../../pi-session-parser.js";
import {
	deleteManagedSession,
	filterManagedSessions,
	findManagedSessionById,
	lockPathFor,
} from "../../registry.js";
import { withDirectoryLock } from "../../lock.js";
import type { ManagedSessionRecord, MeshPaths, SessionSummary } from "../../types.js";
import { getMesh, getSessionSelector, resolveFolder } from "../context.js";
import { SessionNotFoundError, UsageError } from "../errors.js";
import { assertNotAlreadyActive, findManagedById, findManagedByReference, refreshStaleManagedSessions } from "../managed.js";
import { printManagedSession } from "../output.js";
import { getBool, getNumber, type ParsedArgs } from "../parser.js";

async function confirmDeleteSessionFile(sessionFile: string): Promise<boolean> {
	if (!process.stdin.isTTY || !process.stderr.isTTY) {
		throw new Error("--delete-file requires an interactive terminal. Pass --force to delete the session file without confirmation.");
	}
	const rl = createInterface({ input: process.stdin, output: process.stderr });
	try {
		for (;;) {
			const answer = (await rl.question(`Delete session file ${sessionFile}? [Y/n] `)).trim().toLowerCase();
			if (answer === "" || answer === "y" || answer === "yes") return true;
			if (answer === "n" || answer === "no") return false;
			console.error("Please answer y or n.");
		}
	} finally {
		rl.close();
	}
}

async function removeExistingFile(filePath: string): Promise<boolean> {
	try {
		await fs.rm(filePath);
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
		throw error;
	}
}

async function deleteSession(parsed: ParsedArgs, mesh: MeshPaths, managedSessions: ManagedSessionRecord[]): Promise<void> {
	const sessionId = parsed.positionals[2];
	const record = findManagedById(managedSessions, sessionId);
	if (!record) throw new SessionNotFoundError(`No managed session found with ID ${JSON.stringify(sessionId)}.`);
	const deleteFileRequested = getBool(parsed, "delete-file");
	const force = getBool(parsed, "force");
	if (force && !deleteFileRequested) throw new UsageError("--force requires --delete-file.");
	const confirmedSessionFile = record.sessionFile;
	await assertNotAlreadyActive(record, "deleting it");
	const deleteFileApproved = deleteFileRequested && (force || await confirmDeleteSessionFile(confirmedSessionFile));
	const result = await withDirectoryLock(lockPathFor(mesh, record.meshId), async () => {
		const latest = await findManagedSessionById(mesh, record.meshId);
		if (!latest) throw new SessionNotFoundError(`Session ${record.meshId} was deleted concurrently.`);
		await assertNotAlreadyActive(latest, "deleting it");
		let deletedFile = false;
		if (deleteFileApproved) {
			if (!force && latest.sessionFile !== confirmedSessionFile) {
				throw new Error(`Session file changed from ${confirmedSessionFile} to ${latest.sessionFile}; rerun delete to confirm the new file.`);
			}
			deletedFile = await removeExistingFile(latest.sessionFile);
		}
		if (latest.socketPath) await fs.rm(latest.socketPath, { force: true }).catch(() => undefined);
		await deleteManagedSession(mesh, latest.meshId);
		return { record: latest, deletedFile };
	});
	if (getBool(parsed, "json")) {
		console.log(JSON.stringify({ ok: true, deleted: result.record, deletedFile: result.deletedFile }, null, 2));
		return;
	}
	console.log(`Deleted managed session ${result.record.meshId} from the pi-mesh registry.`);
	if (result.deletedFile) console.log(`Deleted session file ${result.record.sessionFile}.`);
	else if (deleteFileRequested) console.log(`Kept session file ${result.record.sessionFile}.`);
	else console.log(`Kept session file ${result.record.sessionFile}. Pass --delete-file to remove it too.`);
}

export async function cmdSessions(parsed: ParsedArgs): Promise<void> {
	const subcommand = parsed.positionals[1] || "list";
	const asJson = getBool(parsed, "json");
	const verbose = getBool(parsed, "verbose");
	const mesh = await getMesh();
	const selector = await getSessionSelector(parsed);
	const allManaged = await refreshStaleManagedSessions(mesh);
	const managed = filterManagedSessions(allManaged, selector);

	if (subcommand === "list") {
		if (asJson) {
			console.log(JSON.stringify({ ok: true, count: managed.length, filters: selector, sessions: managed }, null, 2));
			return;
		}
		console.log(`Managed sessions (${managed.length})`);
		console.log("");
		if (managed.length) for (const record of managed) printManagedSession(record, verbose);
		else console.log("[none]");
		return;
	}

	if (subcommand === "delete") return deleteSession(parsed, mesh, allManaged);

	if (subcommand === "search") {
		const query = parsed.positionals.slice(2).join(" ").trim();
		const queryLower = query.toLowerCase();
		const managedMatches = managed.filter((record) =>
			[record.meshId, record.name, record.folder, record.sessionFile, record.rawSessionId, ...(record.labels ?? [])]
				.filter(Boolean)
				.some((value) => String(value).toLowerCase().includes(queryLower)),
		);
		const includeUnmanaged = getBool(parsed, "include-unmanaged");
		const unmanaged = includeUnmanaged
			? await searchSessions({
				query,
				limit: getNumber(parsed, "limit", DEFAULT_SESSION_SEARCH_LIMIT),
				folder: selector.folder,
				excludePaths: allManaged.map((record) => record.sessionFile),
				excludeRawSessionIds: allManaged.map((record) => record.rawSessionId).filter((id): id is string => Boolean(id)),
			})
			: [];
		if (asJson) {
			console.log(JSON.stringify({
				ok: true,
				query,
				includeUnmanaged,
				counts: { managed: managedMatches.length, unmanaged: unmanaged.length },
				managed: managedMatches,
				unmanaged,
			}, null, 2));
			return;
		}
		console.log(`Managed matches (${managedMatches.length})`);
		console.log("");
		if (managedMatches.length) for (const record of managedMatches) printManagedSession(record, verbose);
		else console.log("[none]\n");
		if (includeUnmanaged) {
			console.log(`Unmanaged Pi matches (${unmanaged.length})`);
			console.log("");
			if (!unmanaged.length) console.log("[none]");
			for (const item of unmanaged) {
				console.log(`${item.rawSessionId} · ${item.sessionName || item.repoName || "[unnamed]"}`);
				console.log(`  folder: ${item.cwd || "[unknown]"}`);
				if (verbose) {
					console.log(`  path: ${item.path}`);
					console.log(`  updatedAt: ${formatTimestamp(item.updatedAt)}`);
					console.log(`  lastUser: ${truncate(compactWhitespace(item.lastUser || item.firstUser || ""), 160)}`);
				}
				console.log("");
			}
		}
		return;
	}

	throw new UsageError(`Unknown sessions subcommand: ${subcommand}`);
}

async function resolveSessionFile(
	mesh: MeshPaths,
	sessionIdOrPath: string,
): Promise<{ sessionFile: string; folder: string; managed?: ManagedSessionRecord; summary?: SessionSummary }> {
	const managedSessions = await refreshStaleManagedSessions(mesh);
	const managed = findManagedByReference(managedSessions, sessionIdOrPath);
	if (managed) return { sessionFile: managed.sessionFile, folder: managed.folder, managed };
	try {
		const session = await resolveExactSessionSpec(sessionIdOrPath);
		return { sessionFile: session.path, folder: await resolveFolder(session.cwd || process.cwd()), summary: session };
	} catch (error) {
		throw new SessionNotFoundError(error instanceof Error ? error.message : String(error));
	}
}

export async function cmdTranscript(parsed: ParsedArgs): Promise<void> {
	const spec = parsed.positionals[1];
	const resolved = await resolveSessionFile(await getMesh(), spec);
	if (!(await exists(resolved.sessionFile))) {
		const payload = { ok: true, managed: resolved.managed, sessionFile: resolved.sessionFile, transcriptAvailable: false, turns: [] };
		if (getBool(parsed, "json")) console.log(JSON.stringify(payload, null, 2));
		else {
			console.log(`# ${resolved.sessionFile}`);
			console.log("[transcript not available yet]");
			if (resolved.managed) console.log(`managed: ${resolved.managed.meshId} · ${resolved.managed.kind} · ${resolved.managed.status}`);
		}
		return;
	}
	const data = resolved.summary ? await loadSessionDataForSession(resolved.summary) : await loadSessionData(resolved.sessionFile);
	const turns = tail(data.turns, Math.max(1, getNumber(parsed, "last", DEFAULT_TRANSCRIPT_TURNS)));
	if (getBool(parsed, "json")) {
		console.log(JSON.stringify({ ok: true, managed: resolved.managed, session: data.session, turns }, null, 2));
		return;
	}
	console.log(`# ${data.session.path}`);
	console.log(`rawSessionId: ${data.session.rawSessionId}`);
	console.log("");
	for (const turn of turns) {
		console.log(`## Turn ${turn.index} · ${formatTimestamp(turn.startedAt)}`);
		console.log(`user: ${truncate(compactWhitespace(turn.user.text || ""), 260)}`);
		console.log(`assistantMessages: ${turn.assistantMessages.length} · toolCalls: ${turn.toolInvocations.length} · failures: ${turn.failures.length}`);
		console.log("");
		if (getBool(parsed, "show-tools")) {
			for (const tool of turn.toolInvocations) {
				console.log(renderToolLine(tool));
				console.log("");
			}
		} else {
			console.log(turn.finalAssistant?.text || "[no assistant text]");
			console.log("");
		}
	}
}

export async function cmdState(parsed: ParsedArgs): Promise<void> {
	const spec = parsed.positionals[1];
	const resolved = await resolveSessionFile(await getMesh(), spec);
	if (!(await exists(resolved.sessionFile))) {
		const payload = {
			ok: true,
			managed: resolved.managed,
			sessionFile: resolved.sessionFile,
			transcriptAvailable: false,
			counts: { entries: 0, events: 0, turns: 0, tools: 0, failures: 0 },
			lastTurn: null,
		};
		if (getBool(parsed, "json")) console.log(JSON.stringify(payload, null, 2));
		else {
			console.log(`${resolved.managed?.rawSessionId || resolved.managed?.meshId || spec} · ${resolved.managed?.name || "managed session"}`);
			console.log(`path: ${resolved.sessionFile}`);
			console.log(`folder: ${resolved.folder}`);
			if (resolved.managed) console.log(`managed: ${resolved.managed.meshId} · ${resolved.managed.kind} · ${resolved.managed.status}`);
			console.log("transcript: not available yet");
		}
		return;
	}
	const data = resolved.summary ? await loadSessionDataForSession(resolved.summary) : await loadSessionData(resolved.sessionFile);
	const lastTurn = data.turns[data.turns.length - 1];
	const payload = {
		ok: true,
		managed: resolved.managed,
		session: data.session,
		counts: {
			entries: data.transcript.entries.length,
			events: data.events.length,
			turns: data.turns.length,
			tools: data.toolInvocations.length,
			failures: data.toolInvocations.filter((tool) => tool.failed).length,
		},
		lastTurn: lastTurn
			? { index: lastTurn.index, startedAt: lastTurn.startedAt, user: lastTurn.user.text, assistant: lastTurn.finalAssistant?.text || null }
			: null,
	};
	if (getBool(parsed, "json")) {
		console.log(JSON.stringify(payload, null, 2));
		return;
	}
	console.log(`${data.session.rawSessionId} · ${data.session.sessionName || data.session.repoName}`);
	console.log(`path: ${data.session.path}`);
	console.log(`folder: ${data.session.cwd}`);
	if (resolved.managed) console.log(`managed: ${resolved.managed.meshId} · ${resolved.managed.kind} · ${resolved.managed.status}`);
	console.log(`turns: ${payload.counts.turns} · tools: ${payload.counts.tools} · failures: ${payload.counts.failures}`);
	if (payload.lastTurn) {
		console.log(`lastUser: ${truncate(compactWhitespace(payload.lastTurn.user || ""), 180)}`);
		console.log(`lastAssistant: ${truncate(compactWhitespace(payload.lastTurn.assistant || ""), 180)}`);
	}
}
