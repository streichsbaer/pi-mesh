import { promises as fs } from "node:fs";
import { getCurrentManagedSessionId } from "../../current-session.js";
import { exists } from "../../utils.js";
import { resolveExactSessionSpec } from "../../pi-session-parser.js";
import { filterManagedSessions, lockPathFor, upsertManagedSession } from "../../registry.js";
import { withDirectoryLock } from "../../lock.js";
import { mergeModelSelection } from "../../model-selection-input.js";
import type { DeliveryMode, ManagedSessionRecord, MeshPaths, ModelSelection } from "../../types.js";
import {
	getDelivery,
	getMesh,
	getModelSelection,
	getSessionSelector,
	hasSessionSelectors,
	validateCliModelSelection,
} from "../context.js";
import { commandUsage } from "../contract.js";
import { SessionNotFoundError, UsageError } from "../errors.js";
import { findManagedById, findManagedByReference, isStaleSocketError, refreshStaleManagedSessions } from "../managed.js";
import { getBool, getString, type ParsedArgs } from "../parser.js";

async function deliverToManagedSession(
	mesh: MeshPaths,
	managed: ManagedSessionRecord,
	message: string,
	delivery: DeliveryMode,
	rawModelSelection: ModelSelection | undefined,
	stream: boolean,
): Promise<{ delivery: "live" | "wake"; session: ManagedSessionRecord }> {
	const sessionFileExists = await exists(managed.sessionFile);
	const pendingModelSelection = !sessionFileExists ? managed.pendingModelSelection : undefined;
	const usingPendingModelSelection = Boolean(pendingModelSelection);
	const modelSelection = await validateCliModelSelection(managed.folder, mergeModelSelection(pendingModelSelection, rawModelSelection));
	const socket = managed.socketPath;
	if (socket && (await exists(socket))) {
		const { sendToLiveSocket } = await import("../../pi-runner.js");
		try {
			await sendToLiveSocket(socket, message, delivery, modelSelection);
			if (usingPendingModelSelection) managed = await upsertManagedSession(mesh, { ...managed, pendingModelSelection: undefined });
			return { delivery: "live", session: managed };
		} catch (error) {
			if (!isStaleSocketError(error)) throw error;
			await fs.rm(socket, { force: true }).catch(() => undefined);
			managed = await upsertManagedSession(mesh, {
				...managed,
				status: "offline",
				socketPath: undefined,
				pid: undefined,
				lastError: undefined,
			});
		}
	}

	let response: { delivery: "live" | "wake"; session: ManagedSessionRecord } | undefined;
	await withDirectoryLock(lockPathFor(mesh, managed.meshId), async () => {
		const { runHeadlessTurn } = await import("../../pi-runner.js");
		await upsertManagedSession(mesh, { ...managed, status: "busy", lastError: undefined });
		try {
			const result = await runHeadlessTurn({
				cwd: managed.folder,
				meshId: managed.meshId,
				sessionFile: managed.sessionFile,
				message,
				delivery: "prompt",
				stream,
				modelSelection,
			});
			const next = await upsertManagedSession(mesh, {
				...managed,
				sessionFile: result.sessionFile || managed.sessionFile,
				rawSessionId: result.rawSessionId,
				status: "offline",
				pid: undefined,
				socketPath: undefined,
				lastError: undefined,
				pendingModelSelection: undefined,
			});
			response = { delivery: "wake", session: next };
		} catch (error) {
			await upsertManagedSession(mesh, { ...managed, status: "error", lastError: error instanceof Error ? error.message : String(error) });
			throw error;
		}
	});
	return response!;
}

export async function cmdSend(parsed: ParsedArgs): Promise<void> {
	const usage = commandUsage(["send"]);
	const positionals = parsed.positionals.slice(1);
	const selector = await getSessionSelector(parsed);
	const hasSelectors = hasSessionSelectors(selector);
	const broadcast = getBool(parsed, "broadcast");
	const optionMessage = getString(parsed, "message")?.trim();
	let sessionId: string | undefined;
	let message: string;

	if (broadcast) {
		if (!hasSelectors) throw new UsageError("--broadcast requires at least one selector: --folder, --name, or --label.");
		if (positionals.length) throw new UsageError("Broadcast messages must be supplied with --message; positional values are not allowed with --broadcast.");
		if (!optionMessage) throw new UsageError("--broadcast requires --message <text>.");
		message = optionMessage;
	} else {
		if (hasSelectors) throw new UsageError("Selector-based sends require --broadcast and --message <text>.");
		sessionId = positionals[0];
		const positionalMessage = positionals.slice(1).join(" ").trim();
		if (!sessionId) throw new UsageError(`Usage: ${usage}`);
		if (positionalMessage && optionMessage) throw new UsageError("Provide the message either positionally or with --message, not both.");
		message = positionalMessage || optionMessage || "";
		if (!message) throw new UsageError(`Usage: ${usage}`);
	}

	const rawModelSelection = getModelSelection(parsed);
	const mesh = await getMesh();
	const managedSessions = await refreshStaleManagedSessions(mesh);
	const currentSessionId = getCurrentManagedSessionId();
	let excludedCurrentSession = false;
	let matches: ManagedSessionRecord[];
	if (sessionId) {
		const exact = findManagedById(managedSessions, sessionId);
		if (exact) {
			if (exact.meshId === currentSessionId) {
				throw new UsageError(`Cannot send to the current session ${exact.meshId}; target another managed session.`);
			}
			matches = [exact];
		} else {
			const alternateReference = findManagedByReference(managedSessions, sessionId);
			if (alternateReference) {
				throw new UsageError(`This session is already managed as ${alternateReference.meshId}. Use that managed session ID with pi-mesh send.`);
			}
			const readable = await resolveExactSessionSpec(sessionId).catch(() => null);
			if (readable) {
				throw new UsageError(
					`Session is readable but not managed: ${readable.path}\nClose the original Pi TUI, then run: pi-mesh attach ${JSON.stringify(readable.path)}`,
				);
			}
			throw new SessionNotFoundError(`No managed session found with ID ${JSON.stringify(sessionId)}.`);
		}
	} else {
		matches = filterManagedSessions(managedSessions, selector);
		if (!matches.length) throw new SessionNotFoundError("No managed sessions match the broadcast selectors.");
		if (currentSessionId && matches.some((record) => record.meshId === currentSessionId)) {
			excludedCurrentSession = true;
			matches = matches.filter((record) => record.meshId !== currentSessionId);
		}
	}

	const results = [];
	for (const managed of matches) {
		results.push(await deliverToManagedSession(mesh, managed, message, getDelivery(parsed), rawModelSelection, getBool(parsed, "stream")));
	}
	if (getBool(parsed, "json")) {
		console.log(JSON.stringify({
			ok: true,
			results,
			sessions: results.map((result) => result.session),
			excludedCurrentSession: excludedCurrentSession ? currentSessionId : undefined,
		}, null, 2));
		return;
	}
	if (excludedCurrentSession) console.log(`Skipped current session ${currentSessionId}.`);
	for (const result of results) {
		if (result.delivery === "live") console.log(`Sent to live session ${result.session.meshId}`);
		else console.log(`Woke session ${result.session.meshId}, delivered message, and shut it down.`);
	}
}
