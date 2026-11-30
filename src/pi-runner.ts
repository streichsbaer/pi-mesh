import { promises as fs } from "node:fs";
import {
	type CreateAgentSessionRuntimeFactory,
	createAgentSessionFromServices,
	createAgentSessionRuntime,
	createAgentSessionServices,
	getAgentDir,
	InteractiveMode,
	SessionManager,
} from "@earendil-works/pi-coding-agent";
import { setCurrentManagedSessionId, withCurrentManagedSession } from "./current-session.js";
import {
	getSessionContextSnapshot,
	hasModelSelection,
	isThinkingLevel,
	modelMatches,
	persistExplicitSelectionIfNeeded,
	persistThinkingLevelIfNeeded,
	resolveRequestedModelSelection,
	resolveSessionModelSelection,
} from "./model-selection.js";
import { startSessionSocket, type SessionSocketServer } from "./live-socket.js";
import type { DeliveryMode, ModelSelection } from "./types.js";
export { sendToLiveSocket } from "./live-socket.js";

interface RunHeadlessTurnOptions {
	cwd: string;
	meshId?: string;
	sessionFile?: string;
	message: string;
	delivery?: DeliveryMode;
	stream?: boolean;
	modelSelection?: ModelSelection;
}

export interface InteractiveSessionBinding {
	meshId: string;
	onStatus: (status: "running" | "idle" | "busy" | "offline" | "error", error?: string) => Promise<void>;
	onMaterialized: () => Promise<void>;
}

interface RunInteractiveOptions {
	cwd: string;
	sessionFile?: string;
	name?: string;
	initialMessage?: string;
	socketPath: string;
	modelSelection?: ModelSelection;
	bindSession: (target: { sessionFile: string; rawSessionId: string; cwd: string; name?: string }) => Promise<InteractiveSessionBinding>;
	assertSessionAvailable: (sessionFile: string) => Promise<void>;
}

interface CreatePersistentSessionOptions {
	cwd: string;
	name?: string;
	modelSelection?: ModelSelection;
}

type AgentSessionInstance = Awaited<ReturnType<typeof createAgentSessionFromServices>>["session"];
type AgentSessionServices = Awaited<ReturnType<typeof createAgentSessionServices>>;
type SessionStartEvent = Parameters<typeof createAgentSessionFromServices>[0]["sessionStartEvent"];

async function createAgentSessionWithModelSelection(options: {
	services: AgentSessionServices;
	sessionManager: SessionManager;
	sessionStartEvent?: SessionStartEvent;
	modelSelection?: ModelSelection;
}): ReturnType<typeof createAgentSessionFromServices> {
	const snapshot = getSessionContextSnapshot(options.sessionManager);
	const resolved = resolveSessionModelSelection(options.services.modelRuntime, snapshot, options.modelSelection);
	const thinkingLevelForCreate = snapshot.messages.length > 0 && resolved.explicitThinking && snapshot.hasThinkingEntry && isThinkingLevel(snapshot.thinkingLevel)
		? snapshot.thinkingLevel
		: resolved.thinkingLevel;
	const created = await createAgentSessionFromServices({
		services: options.services,
		sessionManager: options.sessionManager,
		sessionStartEvent: options.sessionStartEvent,
		model: resolved.model,
		thinkingLevel: thinkingLevelForCreate,
	});
	await persistExplicitSelectionIfNeeded(created.session, snapshot, resolved);
	return created;
}

async function applyModelSelectionToLiveSession(session: AgentSessionInstance, selection: ModelSelection | undefined): Promise<void> {
	if (!hasModelSelection(selection)) return;
	const resolved = resolveRequestedModelSelection(session.modelRuntime, selection);
	if (resolved.model && !modelMatches(session.model, resolved.model)) await session.setModel(resolved.model);
	if (resolved.thinkingLevel) persistThinkingLevelIfNeeded(session, resolved.thinkingLevel);
}

export async function validateModelSelection(options: { cwd: string; modelSelection?: ModelSelection }): Promise<ModelSelection | undefined> {
	if (!hasModelSelection(options.modelSelection)) return undefined;
	const services = await createAgentSessionServices({ cwd: options.cwd });
	try {
		const resolved = resolveRequestedModelSelection(services.modelRuntime, options.modelSelection);
		if (resolved.warning) console.error(`Warning: ${resolved.warning}`);
		return {
			provider: resolved.model?.provider,
			model: resolved.model?.id,
			thinkingLevel: resolved.thinkingLevel,
		};
	} finally {
		await services.modelRuntime.settleCredentialWrites();
	}
}

async function deliverToSession(
	session: AgentSessionInstance,
	message: string,
	delivery: DeliveryMode = "auto",
	accepted: () => void = () => undefined,
): Promise<void> {
	await session.prompt(message, {
		streamingBehavior: delivery === "steer" ? "steer" : delivery === "prompt" ? undefined : "followUp",
		preflightResult: accepted,
	});
}

export async function createPersistentSession(
	options: CreatePersistentSessionOptions,
): Promise<{ sessionFile?: string; rawSessionId: string }> {
	const sessionManager = SessionManager.create(options.cwd);
	if (options.name) sessionManager.appendSessionInfo(options.name);
	const services = await createAgentSessionServices({ cwd: options.cwd });
	let session: AgentSessionInstance | undefined;
	try {
		({ session } = await createAgentSessionWithModelSelection({ services, sessionManager, modelSelection: options.modelSelection }));
		return { sessionFile: session.sessionFile, rawSessionId: session.sessionId };
	} finally {
		session?.dispose();
		await services.modelRuntime.settleCredentialWrites();
	}
}

async function fileExists(filePath: string | undefined): Promise<boolean> {
	if (!filePath) return false;
	try {
		await fs.access(filePath);
		return true;
	} catch {
		return false;
	}
}

export async function runHeadlessTurn(options: RunHeadlessTurnOptions): Promise<{ sessionFile?: string; rawSessionId: string }> {
	const sessionManager = options.sessionFile && (await fileExists(options.sessionFile))
		? SessionManager.open(options.sessionFile, undefined, options.cwd)
		: SessionManager.create(options.cwd);
	const services = await createAgentSessionServices({ cwd: options.cwd });
	let session: AgentSessionInstance | undefined;

	try {
		const created = await createAgentSessionWithModelSelection({ services, sessionManager, modelSelection: options.modelSelection });
		session = created.session;
		if (options.stream) {
			session.subscribe((event) => {
				if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta") {
					process.stdout.write(event.assistantMessageEvent.delta);
				}
			});
		}

		await withCurrentManagedSession(options.meshId, async () => {
			await deliverToSession(created.session, options.message, options.delivery ?? "auto");
			await created.session.waitForIdle();
		});
		if (options.stream) process.stdout.write("\n");
		return { sessionFile: session.sessionFile, rawSessionId: session.sessionId };
	} finally {
		session?.dispose();
		await services.modelRuntime.settleCredentialWrites();
	}
}

export async function runInteractive(options: RunInteractiveOptions): Promise<void> {
	await withCurrentManagedSession(undefined, async () => {
		let active: { session: AgentSessionInstance; binding: InteractiveSessionBinding; unsubscribe: () => void } | undefined;
		let runtime: Awaited<ReturnType<typeof createAgentSessionRuntime>> | undefined;
		let server: SessionSocketServer | undefined;
		const remoteRequests = new Map<AgentSessionInstance, number>();
		const release = async (previous = active) => {
			if (active === previous) active = undefined;
			if (!previous) return;
			previous.unsubscribe();
			try {
				await previous.session.modelRuntime.settleCredentialWrites();
			} finally {
				await previous.binding.onStatus("offline");
			}
		};
		const createRuntime: CreateAgentSessionRuntimeFactory = async ({ cwd, sessionManager, sessionStartEvent }) => {
			const previous = active?.session;
			const previousModel = previous?.model;
			await release();
			const sessionFile = sessionManager.getSessionFile();
			if (!sessionFile) throw new Error("Managed TUI sessions must be persistent.");
			const binding = await options.bindSession({ sessionFile, rawSessionId: sessionManager.getSessionId(), cwd, name: sessionManager.getSessionName() });
			setCurrentManagedSessionId(binding.meshId);
			let session: AgentSessionInstance | undefined;
			let services: AgentSessionServices | undefined;
			try {
				if (!sessionStartEvent && options.name) sessionManager.appendSessionInfo(options.name);
				services = await createAgentSessionServices({
					cwd,
					resourceLoaderOptions: {
						extensionFactories: [(pi) => {
							const blockDuringDelivery = () => {
								if (session && remoteRequests.has(session)) return { cancel: true as const };
							};
							pi.on("session_before_fork", (_event, ctx) => {
								const blocked = blockDuringDelivery();
								if (blocked) ctx.ui.notify("Wait for delivered work to finish before forking.", "warning");
								return blocked;
							});
							pi.on("session_before_switch", async (event, ctx) => {
								if (blockDuringDelivery()) {
									ctx.ui.notify("Wait for delivered work to finish before switching sessions.", "warning");
									return { cancel: true };
								}
								if (!event.targetSessionFile || event.targetSessionFile === sessionFile) return;
								try {
									await options.assertSessionAvailable(event.targetSessionFile);
								} catch (error) {
									ctx.ui.notify((error as Error).message, "error");
									return { cancel: true };
								}
							});
						}],
					},
				});
				const currentModel = previousModel && services.modelRuntime.getModel(previousModel.provider, previousModel.id);
				const inheritedSelection: ModelSelection | undefined = sessionStartEvent?.reason === "new" && previous && currentModel && services.modelRuntime.hasConfiguredAuth(currentModel.provider) ? {
					provider: currentModel.provider, model: currentModel.id, thinkingLevel: previous.thinkingLevel,
				} : undefined;
				const created = await createAgentSessionWithModelSelection({
					services, sessionManager, sessionStartEvent,
					modelSelection: !sessionStartEvent ? options.modelSelection : inheritedSelection,
				});
				session = created.session;
				const current = session;
				const unsubscribe = current.subscribe((event) => {
					if (event.type === "agent_settled" && active?.session === current) {
						const updates = [binding.onMaterialized()];
						if (!remoteRequests.has(current) && !current.isStreaming) updates.push(binding.onStatus("idle"));
						void Promise.all(updates).catch((error) => console.error(`Could not update session metadata: ${(error as Error).message}`));
					}
				});
				active = { session: current, binding, unsubscribe };
				await binding.onStatus("running");
				return { ...created, services, diagnostics: services.diagnostics };
			} catch (error) {
				session?.dispose();
				await services?.modelRuntime.settleCredentialWrites();
				active = undefined;
				await binding.onStatus("offline", (error as Error).message);
				throw error;
			}
		};

		try {
			const sessionManager = options.sessionFile ? SessionManager.open(options.sessionFile, undefined, options.cwd) : SessionManager.create(options.cwd);
			runtime = await createAgentSessionRuntime(createRuntime, { cwd: options.cwd, agentDir: getAgentDir(), sessionManager });
			// Pi's import pre-switch event names a destination that has not been copied yet.
			const importFromJsonl = runtime.importFromJsonl.bind(runtime);
			runtime.importFromJsonl = async (inputPath, cwdOverride) => {
				try {
					await options.assertSessionAvailable(inputPath);
				} catch (error) {
					active?.session.extensionRunner.createContext().ui.notify((error as Error).message, "error");
					return { cancelled: true };
				}
				return importFromJsonl(inputPath, cwdOverride);
			};
			server = await startSessionSocket({
				socketPath: options.socketPath,
				getSession: () => {
					if (!active) throw new Error("TUI is switching sessions; rediscover sessions and retry.");
					return active.session;
				},
				applyModelSelection: applyModelSelectionToLiveSession,
				deliverToSession,
				onRequestStart: (session) => {
					remoteRequests.set(session, (remoteRequests.get(session) ?? 0) + 1);
					return () => {
						const pending = remoteRequests.get(session)! - 1;
						if (pending > 0) remoteRequests.set(session, pending);
						else remoteRequests.delete(session);
					};
				},
				onStatus: async (session, status, error) => {
					if (active?.session !== session) return;
					if (status !== "busy" && (remoteRequests.has(session) || session.isStreaming)) {
						await active.binding.onStatus("busy");
					} else {
						await active.binding.onStatus(status, error);
					}
				},
			});
			const mode = new InteractiveMode(runtime, {
				migratedProviders: [], modelFallbackMessage: undefined,
				initialMessage: options.initialMessage, initialImages: [], initialMessages: [],
			});
			await mode.run();
		} finally {
			const previous = active;
			active = undefined;
			const failures: unknown[] = [];
			const clean = async (action: () => Promise<unknown> | undefined) => {
				try { await action(); } catch (error) { failures.push(error); }
			};
			await clean(() => server?.close());
			await clean(() => runtime?.session.abort());
			await clean(() => release(previous));
			await clean(() => fs.rm(options.socketPath, { force: true }));
			await clean(() => runtime?.dispose());
			if (failures.length) throw new AggregateError(failures, `TUI cleanup failed: ${failures.map((error) => (error as Error).message).join("; ")}`);
		}
	});
}
