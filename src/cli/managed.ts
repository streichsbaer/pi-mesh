import { promises as fs } from "node:fs";
import { exists, isProcessAlive } from "../utils.js";
import {
	createMeshId,
	findManagedSessionById,
	listManagedSessions,
	lockPathFor,
	normalizeLabels,
	upsertManagedSession,
} from "../registry.js";
import { withDirectoryLock } from "../lock.js";
import type { ManagedSessionRecord, MeshPaths, ModelSelection } from "../types.js";
import { SessionActiveError } from "./errors.js";

function isLiveStatus(status: ManagedSessionRecord["status"]): boolean {
	return status === "running" || status === "idle" || status === "busy" || status === "starting";
}

async function activeSessionReason(record: ManagedSessionRecord): Promise<string | undefined> {
	if (isLiveStatus(record.status)) return `status=${record.status}`;
	if (record.socketPath && await exists(record.socketPath)) return `socket=${record.socketPath}`;
	if (record.status === "error" && isProcessAlive(record.pid)) return `pid=${record.pid}`;
	return undefined;
}

export function findManagedById(records: ManagedSessionRecord[], meshId: string): ManagedSessionRecord | undefined {
	return records.find((record) => record.meshId === meshId);
}

export function findManagedByReference(records: ManagedSessionRecord[], reference: string): ManagedSessionRecord | undefined {
	return records.find((record) =>
		record.meshId === reference || record.rawSessionId === reference || record.sessionFile === reference,
	);
}

export async function refreshStaleManagedSessions(mesh: MeshPaths): Promise<ManagedSessionRecord[]> {
	const records = await listManagedSessions(mesh);
	const refreshed: ManagedSessionRecord[] = [];
	for (const record of records) {
		const stale = isLiveStatus(record.status) && (!record.pid || !isProcessAlive(record.pid));
		if (!stale) {
			refreshed.push(record);
			continue;
		}
		if (record.socketPath) await fs.rm(record.socketPath, { force: true }).catch(() => undefined);
		refreshed.push(await upsertManagedSession(mesh, { ...record, status: "offline", socketPath: undefined, pid: undefined }));
	}
	return refreshed;
}

export async function assertNotAlreadyActive(record: ManagedSessionRecord | undefined, action: string): Promise<void> {
	if (!record) return;
	const activeReason = await activeSessionReason(record);
	if (!activeReason) return;
	throw new SessionActiveError(`Session ${record.meshId} is already active (${activeReason}); use pi-mesh send or stop that TUI before ${action}.`);
}

export async function registerSession(
	mesh: MeshPaths,
	input: {
		meshId?: string;
		name?: string;
		labels?: string[];
		folder: string;
		sessionFile: string;
		rawSessionId?: string;
		kind: ManagedSessionRecord["kind"];
		status: ManagedSessionRecord["status"];
		socketPath?: string;
		lastError?: string;
		pendingModelSelection?: ModelSelection;
	},
): Promise<ManagedSessionRecord> {
	const now = new Date().toISOString();
	const meshId = input.meshId || createMeshId({ folder: input.folder, sessionFile: input.sessionFile, rawSessionId: input.rawSessionId });
	return upsertManagedSession(mesh, {
		meshId,
		name: input.name,
		labels: normalizeLabels(input.labels ?? []),
		kind: input.kind,
		status: input.status,
		folder: input.folder,
		sessionFile: input.sessionFile,
		rawSessionId: input.rawSessionId,
		pid: input.status === "offline" ? undefined : process.pid,
		socketPath: input.status === "offline" ? undefined : input.socketPath,
		createdAt: now,
		updatedAt: now,
		lastError: input.lastError,
		pendingModelSelection: input.pendingModelSelection,
	});
}

export async function upsertManagedStatus(
	mesh: MeshPaths,
	record: ManagedSessionRecord,
	patch: Partial<ManagedSessionRecord>,
): Promise<ManagedSessionRecord> {
	const pendingModelSelection = record.pendingModelSelection && (await exists(record.sessionFile)) ? undefined : record.pendingModelSelection;
	const next = { ...record, pendingModelSelection, ...patch };
	if (next.status === "offline") {
		next.pid = undefined;
		next.socketPath = undefined;
	}
	return upsertManagedSession(mesh, next);
}

export async function claimManagedSessionForActivation(
	mesh: MeshPaths,
	record: ManagedSessionRecord,
	patch: Partial<ManagedSessionRecord>,
	action: string,
): Promise<ManagedSessionRecord> {
	return withDirectoryLock(lockPathFor(mesh, record.meshId), async () => {
		const latest = await findManagedSessionById(mesh, record.meshId);
		if (!latest) throw new Error(`Session ${record.meshId} was deleted concurrently.`);
		await assertNotAlreadyActive(latest, action);
		return upsertManagedSession(mesh, { ...latest, ...patch });
	});
}

export function isStaleSocketError(error: unknown): boolean {
	const code = (error as NodeJS.ErrnoException | undefined)?.code;
	return code === "ECONNREFUSED" || code === "ENOENT" || code === "EPIPE" || code === "ECONNRESET";
}
