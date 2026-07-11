import { exists } from "../../utils.js";
import { resolveExactSessionSpec } from "../../pi-session-parser.js";
import { createMeshId, filterManagedSessions, socketPathFor, upsertManagedSession } from "../../registry.js";
import { mergeModelSelection } from "../../model-selection-input.js";
import type { ManagedSessionRecord } from "../../types.js";
import { getLabels, getMesh, getModelSelection, resolveFolder, validateCliModelSelection } from "../context.js";
import { AmbiguousInputError, SessionNotFoundError } from "../errors.js";
import {
	assertNotAlreadyActive,
	claimManagedSessionForActivation,
	findManagedByReference,
	refreshStaleManagedSessions,
	registerSession,
	upsertManagedStatus,
} from "../managed.js";
import { getBool, getString, type ParsedArgs } from "../parser.js";

export async function cmdSpawn(parsed: ParsedArgs): Promise<void> {
	const folder = await resolveFolder(getString(parsed, "folder") || process.cwd());
	const name = getString(parsed, "name");
	const labels = getLabels(parsed);
	const prompt = getString(parsed, "prompt") || parsed.positionals.slice(1).join(" ").trim();
	const attach = getBool(parsed, "attach");
	const modelSelection = await validateCliModelSelection(folder, getModelSelection(parsed));
	const mesh = await getMesh();
	const { createPersistentSession, runHeadlessTurn, runInteractive } = await import("../../pi-runner.js");
	const created = await createPersistentSession({ cwd: folder, name, modelSelection });
	if (!created.sessionFile) throw new Error("Pi did not create a persistent session file.");
	let record = await registerSession(mesh, {
		name,
		labels,
		folder,
		sessionFile: created.sessionFile,
		rawSessionId: created.rawSessionId,
		kind: attach ? "interactive" : "sleeping",
		status: attach ? "starting" : "offline",
		pendingModelSelection: modelSelection && !(await exists(created.sessionFile)) ? modelSelection : undefined,
	});

	if (attach) {
		const socketPath = await socketPathFor(mesh, record.meshId);
		record = await upsertManagedSession(mesh, { ...record, socketPath, status: "starting", kind: "interactive" });
		await runInteractive({
			cwd: folder,
			meshId: record.meshId,
			sessionFile: record.sessionFile,
			name,
			initialMessage: prompt || undefined,
			socketPath,
			modelSelection,
			onSessionFile: async (sessionFile, rawSessionId) => {
				if (!sessionFile) return;
				record = await upsertManagedSession(mesh, {
					...record,
					sessionFile,
					rawSessionId,
					status: "running",
					pid: process.pid,
					socketPath,
					pendingModelSelection: modelSelection && !(await exists(sessionFile)) ? modelSelection : undefined,
				});
			},
			onMaterialized: async () => {
				if (record.pendingModelSelection) record = await upsertManagedStatus(mesh, record, {});
			},
			onStatus: async (status, error) => {
				record = await upsertManagedStatus(mesh, record, { status, lastError: error, pid: process.pid, socketPath });
			},
		});
		return;
	}

	if (prompt) {
		await upsertManagedSession(mesh, { ...record, status: "busy" });
		const result = await runHeadlessTurn({ cwd: folder, meshId: record.meshId, sessionFile: record.sessionFile, message: prompt, delivery: "prompt", stream: getBool(parsed, "stream"), modelSelection });
		record = await upsertManagedSession(mesh, {
			...record,
			sessionFile: result.sessionFile || record.sessionFile,
			rawSessionId: result.rawSessionId,
			status: "offline",
			pid: undefined,
			socketPath: undefined,
			pendingModelSelection: undefined,
		});
	}

	if (getBool(parsed, "json")) console.log(JSON.stringify({ ok: true, mesh, session: record }, null, 2));
	else console.log(`Spawned sleeping session ${record.meshId}`);
}

export async function cmdRun(parsed: ParsedArgs): Promise<void> {
	const folder = await resolveFolder(getString(parsed, "folder") || process.cwd());
	const name = getString(parsed, "name");
	const labels = getLabels(parsed);
	const prompt = getString(parsed, "prompt") || parsed.positionals.slice(1).join(" ").trim();
	const rawModelSelection = getModelSelection(parsed);
	const mesh = await getMesh();
	const managedSessions = await refreshStaleManagedSessions(mesh);

	let existing: ManagedSessionRecord | undefined;
	if (name && !getBool(parsed, "new")) {
		const matches = filterManagedSessions(managedSessions, { folder, name, labels });
		if (matches.length > 1) {
			throw new AmbiguousInputError(
				`Multiple sessions named ${JSON.stringify(name)} match this folder/label selection; use --new or refine the filters.`,
				{ matches: matches.map((record) => ({ meshId: record.meshId, name: record.name, folder: record.folder, status: record.status })) },
			);
		}
		existing = matches[0];
	}
	await assertNotAlreadyActive(existing, "opening another live TUI");

	const pendingModelSelection = existing && !(await exists(existing.sessionFile)) ? existing.pendingModelSelection : undefined;
	const seedModelSelection = mergeModelSelection(pendingModelSelection, rawModelSelection);
	const runFolder = existing?.folder || folder;
	const modelSelection = await validateCliModelSelection(runFolder, seedModelSelection);
	const meshId = existing?.meshId || createMeshId({ folder: runFolder, sessionFile: existing?.sessionFile });
	const socketPath = await socketPathFor(mesh, meshId);
	let record = existing;
	if (record) {
		record = await claimManagedSessionForActivation(mesh, record, {
			name,
			labels: labels.length ? labels : record.labels,
			kind: "interactive",
			status: "starting",
			pid: process.pid,
			socketPath,
			pendingModelSelection: modelSelection && !(await exists(record.sessionFile)) ? modelSelection : undefined,
		}, "opening another live TUI");
	}

	const { runInteractive } = await import("../../pi-runner.js");
	await runInteractive({
		cwd: runFolder,
		meshId,
		sessionFile: record?.sessionFile,
		name,
		initialMessage: prompt || undefined,
		socketPath,
		modelSelection,
		onSessionFile: async (newSessionFile, rawSessionId) => {
			if (!newSessionFile) return;
			record = await registerSession(mesh, {
				meshId,
				name,
				labels: labels.length ? labels : existing?.labels,
				folder: runFolder,
				sessionFile: newSessionFile,
				rawSessionId,
				kind: "interactive",
				status: "running",
				socketPath,
				pendingModelSelection: modelSelection && !(await exists(newSessionFile)) ? modelSelection : undefined,
			});
		},
		onMaterialized: async () => {
			if (record?.pendingModelSelection) record = await upsertManagedStatus(mesh, record, {});
		},
		onStatus: async (status, error) => {
			if (record) record = await upsertManagedStatus(mesh, record, { status, lastError: error, pid: process.pid, socketPath });
		},
	});
}

export async function cmdAttach(parsed: ParsedArgs): Promise<void> {
	const reference = parsed.positionals[1];
	const rawModelSelection = getModelSelection(parsed);
	const mesh = await getMesh();
	const managedSessions = await refreshStaleManagedSessions(mesh);
	const managed = findManagedByReference(managedSessions, reference);
	let resolved: { sessionFile: string; folder: string; managed?: ManagedSessionRecord };
	if (managed) {
		resolved = { sessionFile: managed.sessionFile, folder: managed.folder, managed };
	} else {
		try {
			const session = await resolveExactSessionSpec(reference);
			resolved = { sessionFile: session.path, folder: await resolveFolder(session.cwd || process.cwd()) };
		} catch (error) {
			throw new SessionNotFoundError(error instanceof Error ? error.message : String(error));
		}
	}
	await assertNotAlreadyActive(resolved.managed, "attaching it again");
	const folder = getString(parsed, "folder") ? await resolveFolder(getString(parsed, "folder")) : resolved.folder;
	const pendingModelSelection = resolved.managed && !(await exists(resolved.managed.sessionFile)) ? resolved.managed.pendingModelSelection : undefined;
	const modelSelection = await validateCliModelSelection(folder, mergeModelSelection(pendingModelSelection, rawModelSelection));
	const name = getString(parsed, "name", resolved.managed?.name);
	const labels = getLabels(parsed);
	const meshId = resolved.managed?.meshId || createMeshId({ folder, sessionFile: resolved.sessionFile });
	const socketPath = await socketPathFor(mesh, meshId);
	let record = resolved.managed;
	if (record) {
		record = await claimManagedSessionForActivation(mesh, record, {
			name,
			labels: labels.length ? labels : record.labels,
			folder,
			kind: "attached",
			status: "starting",
			pid: process.pid,
			socketPath,
			pendingModelSelection: modelSelection && !(await exists(record.sessionFile)) ? modelSelection : undefined,
		}, "attaching it again");
	} else {
		console.error("Note: attaching an unmanaged Pi session. Close any other Pi process using the same JSONL file first.");
	}

	const { runInteractive } = await import("../../pi-runner.js");
	await runInteractive({
		cwd: folder,
		meshId,
		sessionFile: record?.sessionFile || resolved.sessionFile,
		name,
		socketPath,
		modelSelection,
		onSessionFile: async (sessionFile, rawSessionId) => {
			if (!sessionFile) return;
			record = await registerSession(mesh, {
				meshId,
				name,
				labels: labels.length ? labels : resolved.managed?.labels,
				folder,
				sessionFile,
				rawSessionId,
				kind: "attached",
				status: "running",
				socketPath,
				pendingModelSelection: modelSelection && !(await exists(sessionFile)) ? modelSelection : undefined,
			});
		},
		onMaterialized: async () => {
			if (record?.pendingModelSelection) record = await upsertManagedStatus(mesh, record, {});
		},
		onStatus: async (status, error) => {
			if (record) record = await upsertManagedStatus(mesh, record, { status, lastError: error, pid: process.pid, socketPath });
		},
	});
}
