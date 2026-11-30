import { exists } from "../../utils.js";
import { resolveExactSessionSpec } from "../../pi-session-parser.js";
import { filterManagedSessions } from "../../registry.js";
import { mergeModelSelection } from "../../model-selection-input.js";
import type { ManagedSessionRecord } from "../../types.js";
import { getLabels, getMesh, getModelSelection, resolveFolder, validateCliModelSelection } from "../context.js";
import { AmbiguousInputError, SessionNotFoundError } from "../errors.js";
import {
	assertNotAlreadyActive,
	findManagedByReference,
	refreshStaleManagedSessions,
	registerSession,
} from "../managed.js";
import { runManagedInteractive } from "../interactive.js";
import { deliverToManagedSession } from "../delivery.js";
import { getBool, getString, type ParsedArgs } from "../parser.js";

export async function cmdSpawn(parsed: ParsedArgs): Promise<void> {
	const folder = await resolveFolder(getString(parsed, "folder") || process.cwd());
	const name = getString(parsed, "name");
	const labels = getLabels(parsed);
	const prompt = getString(parsed, "prompt") || parsed.positionals.slice(1).join(" ").trim();
	const attach = getBool(parsed, "attach");
	const modelSelection = await validateCliModelSelection(folder, getModelSelection(parsed));
	const mesh = await getMesh();
	const { createPersistentSession } = await import("../../pi-runner.js");
	const created = await createPersistentSession({ cwd: folder, name, modelSelection });
	if (!created.sessionFile) throw new Error("Pi did not create a persistent session file.");
	let record = await registerSession(mesh, {
		name,
		labels,
		folder,
		sessionFile: created.sessionFile,
		rawSessionId: created.rawSessionId,
		kind: attach ? "interactive" : "sleeping",
		status: "offline",
		pendingModelSelection: modelSelection && !(await exists(created.sessionFile)) ? modelSelection : undefined,
	});

	if (attach) {
		await runManagedInteractive(mesh, { folder, sessionFile: record.sessionFile, meshId: record.meshId, name, labels, kind: "interactive", initialMessage: prompt || undefined, modelSelection });
		return;
	}

	if (prompt) {
		const result = await deliverToManagedSession(mesh, record.meshId, prompt, "prompt", modelSelection, getBool(parsed, "stream"));
		record = result.session;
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
	await runManagedInteractive(mesh, {
		folder: runFolder, sessionFile: existing?.sessionFile, meshId: existing?.meshId, name,
		labels: labels.length ? labels : existing?.labels ?? [], kind: "interactive",
		initialMessage: prompt || undefined, modelSelection,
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
	if (!resolved.managed) console.error("Note: attaching an unmanaged Pi session. Close any other Pi process using the same JSONL file first.");
	await runManagedInteractive(mesh, {
		folder, sessionFile: resolved.sessionFile, meshId: resolved.managed?.meshId, name,
		labels: labels.length ? labels : resolved.managed?.labels ?? [], kind: "attached", modelSelection,
	});
}
