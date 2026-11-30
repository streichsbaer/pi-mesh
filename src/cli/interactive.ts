import { randomUUID } from "node:crypto";
import { canonicalPath, exists } from "../utils.js";
import { parseSessionSummary } from "../pi-session-parser.js";
import { createMeshId, findManagedSessionById, listManagedSessions, lockPathFor, socketPathFor } from "../registry.js";
import { withDirectoryLock } from "../lock.js";
import { SessionNotFoundError } from "./errors.js";
import type { ManagedSessionRecord, MeshPaths, ModelSelection } from "../types.js";
import { assertNotAlreadyActive, refreshManagedSession, registerSession, upsertManagedStatus } from "./managed.js";

async function findManagedTarget(mesh: MeshPaths, sessionFile: string, rawSessionId?: string): Promise<ManagedSessionRecord | undefined> {
	for (const record of await listManagedSessions(mesh)) {
		if (rawSessionId && record.rawSessionId === rawSessionId) return record;
		if (await canonicalPath(record.sessionFile) === sessionFile) return record;
	}
	return undefined;
}

export async function runManagedInteractive(mesh: MeshPaths, options: {
	folder: string;
	sessionFile?: string;
	meshId?: string;
	name?: string;
	labels: string[];
	kind: ManagedSessionRecord["kind"];
	initialMessage?: string;
	modelSelection?: ModelSelection;
}): Promise<void> {
	const { runInteractive } = await import("../pi-runner.js");
	const socketPath = await socketPathFor(mesh, randomUUID());
	let initial = true;
	await runInteractive({
		cwd: options.folder, sessionFile: options.sessionFile, name: options.name,
		initialMessage: options.initialMessage, socketPath, modelSelection: options.modelSelection,
		assertSessionAvailable: async (sessionFile) => {
			const file = await canonicalPath(sessionFile);
			const summary = await parseSessionSummary(file);
			const existing = await findManagedTarget(mesh, file, summary?.rawSessionId);
			if (!existing) return;
			await withDirectoryLock(lockPathFor(mesh, existing.meshId), async () => {
				const latest = await findManagedSessionById(mesh, existing.meshId);
				if (latest?.socketPath === socketPath) return;
				if (latest) await assertNotAlreadyActive(await refreshManagedSession(mesh, latest), "switching to it");
			});
		},
		bindSession: async (target) => {
			const sessionFile = await canonicalPath(target.sessionFile);
			const folder = await canonicalPath(target.cwd);
			const existing = await findManagedTarget(mesh, sessionFile, target.rawSessionId);
			const expectedMeshId = initial ? options.meshId : undefined;
			const meshId = expectedMeshId ?? existing?.meshId ?? createMeshId({ folder, rawSessionId: target.rawSessionId });
			let record = await withDirectoryLock(lockPathFor(mesh, meshId), async () => {
				const latest = await findManagedSessionById(mesh, meshId);
				if (expectedMeshId && !latest) throw new SessionNotFoundError(`Session ${meshId} was deleted concurrently.`);
				if (latest) await assertNotAlreadyActive(await refreshManagedSession(mesh, latest), "opening another live TUI");
				return registerSession(mesh, {
					meshId, folder, sessionFile, rawSessionId: target.rawSessionId,
					name: initial ? options.name ?? latest?.name ?? target.name : latest?.name ?? target.name,
					labels: initial && options.labels.length ? options.labels : latest?.labels ?? options.labels,
					kind: options.kind, status: "starting", socketPath,
					pendingModelSelection: initial && options.modelSelection && !(await exists(sessionFile)) ? options.modelSelection : undefined,
				});
			});
			initial = false;
			let updates = Promise.resolve();
			const update = (patch: Partial<ManagedSessionRecord>) => {
				const write = async () => { record = await upsertManagedStatus(mesh, record, patch); };
				updates = updates.then(write, write);
				return updates;
			};
			return {
				meshId: record.meshId,
				onStatus: async (status, error) => {
					await update({ status, lastError: error, pid: process.pid, socketPath });
				},
				onMaterialized: async () => {
					if (record.pendingModelSelection) await update({});
				},
			};
		},
	});
}
