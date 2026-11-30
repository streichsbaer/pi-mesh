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

function hasStaleOwner(record: ManagedSessionRecord): boolean {
	return (isLiveStatus(record.status) || record.pid !== undefined || Boolean(record.socketPath)) && !isProcessAlive(record.pid);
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
		if (!hasStaleOwner(record)) {
			refreshed.push(record);
			continue;
		}
		const latest = await withDirectoryLock(lockPathFor(mesh, record.meshId), async () => {
			const current = await findManagedSessionById(mesh, record.meshId);
			return current ? refreshManagedSession(mesh, current) : undefined;
		});
		if (latest) refreshed.push(latest);
	}
	return refreshed;
}

// The caller holds this session's lock while checking and clearing its ownership.
export async function refreshManagedSession(mesh: MeshPaths, record: ManagedSessionRecord): Promise<ManagedSessionRecord> {
	if (!hasStaleOwner(record)) return record;
	if (record.socketPath) await fs.rm(record.socketPath, { force: true }).catch(() => undefined);
	return upsertManagedSession(mesh, { ...record, status: "offline", socketPath: undefined, pid: undefined });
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
