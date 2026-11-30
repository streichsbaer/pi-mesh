import { once } from "node:events";
import { access, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { type AgentSessionRuntime, InteractiveMode, SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cmdAttach, cmdRun, cmdSpawn } from "../src/cli/commands/lifecycle.js";
import { resolveFolder } from "../src/cli/context.js";
import { runManagedInteractive } from "../src/cli/interactive.js";
import { registerSession } from "../src/cli/managed.js";
import { parseArgs } from "../src/cli/parser.js";
import * as sockets from "../src/live-socket.js";
import { runInteractive } from "../src/pi-runner.js";
import { filterManagedSessions, listManagedSessions } from "../src/registry.js";
import type { MeshPaths } from "../src/types.js";

const state = vi.hoisted(() => ({ mesh: undefined as MeshPaths | undefined }));
vi.mock("../src/cli/context.js", async (importOriginal) => ({
	...await importOriginal<typeof import("../src/cli/context.js")>(),
	getMesh: async () => state.mesh!,
}));

let root: string;
let originalAgentDir: string | undefined;

beforeEach(async () => {
	vi.spyOn(process.stdout, "write").mockImplementation(() => true);
	root = await mkdtemp(path.join(tmpdir(), "pi-mesh-lifecycle-"));
	originalAgentDir = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = path.join(root, "agent");
	await mkdir(process.env.PI_CODING_AGENT_DIR, { recursive: true });
	state.mesh = { id: "local", baseDir: root, registryFile: path.join(root, "registry.jsonl"), locksDir: path.join(root, "locks"), socketDirFile: path.join(root, "socket-dir") };
});

afterEach(async () => {
	vi.restoreAllMocks();
	if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
	const socketDir = (await readFile(state.mesh!.socketDirFile, "utf8").catch(() => "")).trim();
	if (socketDir) await rm(socketDir, { recursive: true, force: true });
	await rm(root, { recursive: true, force: true });
});

function mode(body: (runtime: AgentSessionRuntime) => Promise<void>) {
	vi.spyOn(InteractiveMode.prototype, "run").mockImplementation(async function (this: InteractiveMode) {
		await body((this as unknown as { runtimeHost: AgentSessionRuntime }).runtimeHost);
	});
}

async function persist(manager: SessionManager): Promise<string> {
	const file = manager.getSessionFile()!;
	await writeFile(file, `${[manager.getHeader(), ...manager.getEntries()].map((entry) => JSON.stringify(entry)).join("\n")}\n`);
	return file;
}

function deferred() {
	let resolve!: () => void;
	const promise = new Promise<void>((done) => { resolve = done; });
	return { promise, resolve };
}

async function run() {
	await runManagedInteractive(state.mesh!, { folder: await realpath(root), labels: [], kind: "interactive" });
}

describe("interactive lifecycle regressions", () => {
	it.each(["spawn", "run"])("keeps the requested cwd for an unmaterialized %s session and its later resume", async (command) => {
		const folder = path.join(root, "other");
		await mkdir(folder);
		const canonicalFolder = await realpath(folder);
		mode(async (runtime) => {
			expect(runtime.session.sessionManager.getHeader()!.cwd).toBe(canonicalFolder);
			const file = await persist(runtime.session.sessionManager);
			await runtime.newSession();
			await runtime.switchSession(file);
			expect(runtime.cwd).toBe(canonicalFolder);
		});
		if (command === "spawn") {
			await cmdSpawn(parseArgs(["spawn", "--folder", folder, "--attach"]));
		} else {
			await registerSession(state.mesh!, { folder: canonicalFolder, sessionFile: path.join(root, "draft.jsonl"), rawSessionId: "draft", name: "draft", kind: "sleeping", status: "offline" });
			await cmdRun(parseArgs(["run", "--folder", folder, "--name", "draft"]));
		}
	});

	it("attaches with a cwd override when the recorded folder no longer exists", async () => {
		const file = path.join(root, "moved.jsonl");
		await writeFile(file, `${JSON.stringify({ type: "session", version: 3, id: "moved-session", cwd: path.join(root, "gone"), timestamp: new Date().toISOString() })}\n`);
		mode(async (runtime) => { expect(runtime.session.sessionManager.getCwd()).toBe(await realpath(root)); });
		await cmdAttach(parseArgs(["attach", file, "--folder", root]));
	});

	it("canonicalizes a resumed folder so symlink-based folder filters match", async () => {
		const alias = path.join(root, "workspace-link");
		await symlink(await realpath(root), alias, "dir");
		const file = await persist(SessionManager.create(alias));
		mode(async (runtime) => {
			await runtime.switchSession(file);
			const records = await listManagedSessions(state.mesh!);
			const current = records.find((record) => record.rawSessionId === runtime.session.sessionId)!;
			expect(current.folder).toBe(await realpath(root));
			expect(filterManagedSessions(records, { folder: await resolveFolder(alias) })).toContainEqual(current);
		});
		await run();
	});

	it.each(["alias", "copy", "import", "import-url"])("cancels an active session reached through %s before disposing the current session", async (operation) => {
		const owned = SessionManager.create(await realpath(root), path.join(root, "external-sessions"));
		const file = await persist(owned);
		await registerSession(state.mesh!, { folder: await realpath(root), sessionFile: file, rawSessionId: owned.getSessionId(), kind: "interactive", status: "running" });
		const alias = path.join(root, "owned-alias.jsonl");
		await symlink(file, alias);
		const copy = path.join(root, "owned-copy.jsonl");
		await writeFile(copy, await readFile(file));
		mode(async (runtime) => {
			const original = runtime.session;
			const result = operation === "alias" ? await runtime.switchSession(alias)
				: operation === "copy" ? await runtime.switchSession(copy)
				: await runtime.importFromJsonl(operation === "import-url" ? pathToFileURL(file).href : file);
			expect(result).toEqual({ cancelled: true });
			expect(runtime.session).toBe(original);
		});
		await run();
	});

	it.each(["alias", "import"])("allows the current TUI to reopen its own session through %s", async (operation) => {
		mode(async (runtime) => {
			const file = await persist(runtime.session.sessionManager);
			const rawId = runtime.session.sessionId;
			const alias = path.join(root, "self-alias.jsonl");
			await symlink(file, alias);
			const result = operation === "alias" ? await runtime.switchSession(alias) : await runtime.importFromJsonl(file);
			expect(result).toEqual({ cancelled: false });
			expect(runtime.session.sessionId).toBe(rawId);
			expect(await listManagedSessions(state.mesh!)).toHaveLength(1);
		});
		await run();
	});

	it("keeps an offline source's managed ID on import and points it at the copied file", async () => {
		const folder = await realpath(root);
		const source = SessionManager.create(folder, path.join(root, "external-sessions"));
		const sourceFile = await persist(source);
		const originalContent = await readFile(sourceFile, "utf8");
		const registered = await registerSession(state.mesh!, {
			folder, sessionFile: sourceFile, rawSessionId: source.getSessionId(),
			name: "import-source", labels: ["source-label"], kind: "sleeping", status: "offline",
		});
		mode(async (runtime) => {
			expect(await runtime.importFromJsonl(sourceFile)).toEqual({ cancelled: false });
			const importedFile = await realpath(runtime.session.sessionFile!);
			expect(importedFile).not.toBe(await realpath(sourceFile));
			const records = await listManagedSessions(state.mesh!);
			expect(records.filter((record) => record.rawSessionId === source.getSessionId())).toEqual([
				expect.objectContaining({ meshId: registered.meshId, sessionFile: importedFile, name: "import-source", labels: ["source-label"], status: "running" }),
			]);
			expect(await readFile(sourceFile, "utf8")).toBe(originalContent);
			expect((await readFile(importedFile, "utf8")).startsWith(originalContent)).toBe(true);
		});
		await run();
	});

	it.each(["auth", "models"])("falls back on /new when %s changed since the current session started", async (changed) => {
		const agentDir = process.env.PI_CODING_AGENT_DIR!;
		await writeFile(path.join(agentDir, "auth.json"), JSON.stringify({ anthropic: { type: "api_key", key: "test-key" }, google: { type: "api_key", key: "test-key" } }));
		const modelsFile = path.join(agentDir, "models.json");
		if (changed === "models") {
			await writeFile(modelsFile, JSON.stringify({ providers: { "review-provider": { baseUrl: "https://example.invalid", api: "openai-completions", apiKey: "test-key", models: [{ id: "temporary-model" }] } } }));
		}
		mode(async (runtime) => {
			if (changed === "auth") await writeFile(path.join(agentDir, "auth.json"), JSON.stringify({ google: { type: "api_key", key: "test-key" } }));
			else await writeFile(modelsFile, JSON.stringify({ providers: {} }));
			await runtime.newSession();
			expect(runtime.session.model).toBeDefined();
			expect(runtime.session.model!.provider).not.toBe(changed === "auth" ? "anthropic" : "review-provider");
		});
		await cmdRun(parseArgs(["run", "--folder", root, "--model", changed === "auth" ? "anthropic/claude-haiku-4-5" : "review-provider/temporary-model"]));
	});

	it.each(["idle", "error"])("keeps busy while another request is running after an %s outcome", async (outcome) => {
		const firstGate = deferred();
		const secondGate = deferred();
		let status = "";
		mode(async (runtime) => {
			const prompt = vi.spyOn(runtime.session, "prompt").mockImplementation(async (message, options) => {
				options?.preflightResult?.("started");
				await (message === "one" ? firstGate.promise : secondGate.promise);
				if (message === "one" && outcome === "error") throw new Error("first request failed");
			});
			const first = sockets.sendToLiveSocket(path.join(root, "status.sock"), runtime.session.sessionId, "one");
			const verdict = outcome === "error" ? expect(first).rejects.toThrow("first request failed") : expect(first).resolves.toBeUndefined();
			let second: Promise<void> | undefined;
			try {
				await vi.waitFor(() => expect(prompt).toHaveBeenCalledTimes(1));
				second = sockets.sendToLiveSocket(path.join(root, "status.sock"), runtime.session.sessionId, "two");
				await vi.waitFor(() => expect(prompt).toHaveBeenCalledTimes(2));
				firstGate.resolve();
				await verdict;
				expect(status).toBe("busy");
				secondGate.resolve();
				await second;
				expect(status).toBe("idle");
			} finally {
				firstGate.resolve(); secondGate.resolve();
				await Promise.allSettled([first, second]);
			}
		});
		await runInteractive({ cwd: root, socketPath: path.join(root, "status.sock"), assertSessionAvailable: async () => undefined, bindSession: async () => ({ meshId: "status-session", onMaterialized: async () => undefined, onStatus: async (next) => { status = next; } }) });
	});

	it("keeps a healthy streaming session busy when a prompt-only request is rejected", async () => {
		mode(async (runtime) => {
			const [record] = await listManagedSessions(state.mesh!);
			vi.spyOn(runtime.session, "isStreaming", "get").mockReturnValue(true);
			await expect(sockets.sendToLiveSocket(record.socketPath!, record.rawSessionId!, "reject this", "prompt")).rejects.toThrow("Agent is already processing");
			expect((await listManagedSessions(state.mesh!))[0].status).toBe("busy");
		});
		await run();
	});

	it.each([false, true])("updates settled local work without clearing a pending remote request, pending=%s", async (remotePending) => {
		await writeFile(path.join(process.env.PI_CODING_AGENT_DIR!, "auth.json"), JSON.stringify({ google: { type: "api_key", key: "test-key" } }));
		mode(async (runtime) => {
			const session = runtime.session;
			const [record] = await listManagedSessions(state.mesh!);
			const localStarted = deferred();
			const localFinish = deferred();
			const remoteWaiting = deferred();
			const remoteFinish = deferred();
			vi.spyOn(session.agent, "prompt").mockImplementation(async () => {
				localStarted.resolve();
				await localFinish.promise;
			});
			if (remotePending) {
				const waitForIdle = session.waitForIdle.bind(session);
				vi.spyOn(session, "waitForIdle").mockImplementation(async () => {
					remoteWaiting.resolve();
					await waitForIdle();
					await remoteFinish.promise;
				});
				vi.spyOn(session.extensionRunner, "getCommand").mockReturnValue({
					name: "no-op", invocationName: "no-op", handler: async () => undefined,
					sourceInfo: { path: root, source: "user", scope: "user", origin: "top-level" },
				});
			}
			const localTurn = session.prompt("local work");
			let remote: Promise<void> | undefined;
			try {
				await localStarted.promise;
				remote = sockets.sendToLiveSocket(record.socketPath!, record.rawSessionId!, remotePending ? "/no-op" : "remote work", "prompt");
				if (remotePending) await remoteWaiting.promise;
				else await expect(remote).rejects.toThrow("Agent is already processing");
				expect((await listManagedSessions(state.mesh!))[0].status).toBe("busy");
				localFinish.resolve();
				await localTurn;
				await vi.waitFor(async () => expect((await listManagedSessions(state.mesh!))[0].status).toBe(remotePending ? "busy" : "idle"));
				if (remotePending) {
					remoteFinish.resolve();
					await remote;
					expect((await listManagedSessions(state.mesh!))[0].status).toBe("idle");
				}
			} finally {
				localFinish.resolve(); remoteFinish.resolve();
				await Promise.allSettled([localTurn, remote]);
			}
		});
		await cmdRun(parseArgs(["run", "--folder", root, "--model", "google/gemini-3.1-flash-lite"]));
	});

	it("preserves a remote error when its settled metadata update finishes later", async () => {
		await writeFile(path.join(process.env.PI_CODING_AGENT_DIR!, "auth.json"), JSON.stringify({ google: { type: "api_key", key: "test-key" } }));
		const metadataFinish = deferred();
		const socketPath = path.join(root, "metadata.sock");
		const statuses: string[] = [];
		let metadataUpdate!: Promise<void>;
		mode(async (runtime) => {
			vi.spyOn(runtime.session.agent, "prompt").mockRejectedValue(new Error("provider failed"));
			try {
				await expect(sockets.sendToLiveSocket(socketPath, runtime.session.sessionId, "remote work", "prompt")).rejects.toThrow("provider failed");
				expect(statuses).toEqual(["running", "busy", "error"]);
				metadataFinish.resolve();
				await metadataUpdate;
				expect(statuses).toEqual(["running", "busy", "error"]);
			} finally {
				metadataFinish.resolve();
			}
		});
		await runInteractive({
			cwd: root, socketPath, modelSelection: { provider: "google", model: "gemini-3.1-flash-lite" },
			assertSessionAvailable: async () => undefined,
			bindSession: async () => ({
				meshId: "metadata-session", onStatus: async (status) => { statuses.push(status); },
				onMaterialized: () => { metadataUpdate = metadataFinish.promise; return metadataUpdate; },
			}),
		});
	});

	it("closes an idle client connection when the TUI exits", async () => {
		let client: net.Socket | undefined;
		let finished = false;
		mode(async () => {
			const [record] = await listManagedSessions(state.mesh!);
			client = net.createConnection(record.socketPath!);
			client.on("error", () => undefined);
			await once(client, "connect");
		});
		const running = run().then(() => { finished = true; });
		try { await vi.waitFor(() => expect(finished).toBe(true), { timeout: 500 }); }
		finally { client?.destroy(); await running; }
	});

	it.each(["abort", "release"])("still closes, unlinks, and disposes if %s fails during exit", async (failure) => {
		const socket = path.join(root, "cleanup.sock");
		await writeFile(socket, "fixture socket");
		const close = vi.fn(async () => undefined);
		vi.spyOn(sockets, "startSessionSocket").mockResolvedValue({ close });
		let dispose!: ReturnType<typeof vi.spyOn>;
		mode(async (runtime) => {
			dispose = vi.spyOn(runtime, "dispose");
			if (failure === "abort") vi.spyOn(runtime.session, "abort").mockRejectedValueOnce(new Error("abort failed"));
		});
		await expect(runInteractive({ cwd: root, socketPath: socket, assertSessionAvailable: async () => undefined, bindSession: async () => ({ meshId: "cleanup-session", onMaterialized: async () => undefined, onStatus: async (status) => { if (failure === "release" && status === "offline") throw new Error("release failed"); } }) })).rejects.toThrow(`${failure} failed`);
		expect(close).toHaveBeenCalledTimes(1);
		expect(dispose).toHaveBeenCalledTimes(1);
		await expect(access(socket)).rejects.toMatchObject({ code: "ENOENT" });
	});
});
