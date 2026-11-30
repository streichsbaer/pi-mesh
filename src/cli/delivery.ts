import { exists } from "../utils.js";
import { findManagedSessionById, lockPathFor, upsertManagedSession } from "../registry.js";
import { withDirectoryLock } from "../lock.js";
import { mergeModelSelection } from "../model-selection-input.js";
import type { DeliveryMode, ManagedSessionRecord, MeshPaths, ModelSelection } from "../types.js";
import { validateCliModelSelection } from "./context.js";
import { SessionNotFoundError } from "./errors.js";
import { assertNotAlreadyActive, refreshManagedSession } from "./managed.js";

export async function deliverToManagedSession(
	mesh: MeshPaths,
	meshId: string,
	message: string,
	delivery: DeliveryMode,
	rawModelSelection?: ModelSelection,
	stream = false,
): Promise<{ delivery: "live" | "wake"; session: ManagedSessionRecord }> {
	const route = await withDirectoryLock(lockPathFor(mesh, meshId), async () => {
		const latest = await findManagedSessionById(mesh, meshId);
		if (!latest) throw new SessionNotFoundError(`Session ${meshId} was deleted concurrently.`);
		const managed = await refreshManagedSession(mesh, latest);
		const pendingSelection = !(await exists(managed.sessionFile)) ? managed.pendingModelSelection : undefined;
		const modelSelection = await validateCliModelSelection(managed.folder, mergeModelSelection(pendingSelection, rawModelSelection));
		if (managed.socketPath && await exists(managed.socketPath)) {
			return { type: "live" as const, managed, modelSelection };
		}
		await assertNotAlreadyActive(managed, "waking a headless session");
		const { runHeadlessTurn } = await import("../pi-runner.js");
		const busy = await upsertManagedSession(mesh, { ...managed, status: "busy", pid: process.pid, lastError: undefined });
		try {
			const result = await runHeadlessTurn({
				cwd: managed.folder, meshId, sessionFile: managed.sessionFile, message,
				delivery: "prompt", stream, modelSelection,
			});
			const session = await upsertManagedSession(mesh, {
				...busy, sessionFile: result.sessionFile || managed.sessionFile, rawSessionId: result.rawSessionId,
				status: "offline", pid: undefined, socketPath: undefined, pendingModelSelection: undefined,
			});
			return { type: "wake" as const, session };
		} catch (error) {
			await upsertManagedSession(mesh, {
				...busy, status: "error", pid: undefined, lastError: error instanceof Error ? error.message : String(error),
			});
			throw error;
		}
	});
	if (route.type === "wake") return { delivery: "wake", session: route.session };
	const { sendToLiveSocket } = await import("../pi-runner.js");
	await sendToLiveSocket(route.managed.socketPath!, route.managed.rawSessionId!, message, delivery, route.modelSelection);
	return { delivery: "live", session: await findManagedSessionById(mesh, meshId) ?? route.managed };
}
