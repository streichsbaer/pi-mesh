import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { AgentSession, type AgentSessionRuntime, InteractiveMode, SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cmdRun } from "../src/cli/commands/lifecycle.js";
import { parseArgs } from "../src/cli/parser.js";
import { listManagedSessions } from "../src/registry.js";
import { registerSession } from "../src/cli/managed.js";
import { getCurrentManagedSessionId } from "../src/current-session.js";
import { sendToLiveSocket } from "../src/live-socket.js";
import { runInteractive } from "../src/pi-runner.js";
import type { DeliveryMode, MeshPaths } from "../src/types.js";

const state = vi.hoisted(() => ({ mesh: undefined as MeshPaths | undefined }));
vi.mock("../src/cli/context.js", async (importOriginal) => ({
	...await importOriginal<typeof import("../src/cli/context.js")>(),
	getMesh: async () => state.mesh!,
}));

let root: string;
let originalAgentDir: string | undefined;

beforeEach(async () => {
	vi.spyOn(process.stdout, "write").mockImplementation(() => true);
	root = await mkdtemp(path.join(tmpdir(), "pi-mesh-interactive-"));
	originalAgentDir = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = path.join(root, "agent");
	await mkdir(process.env.PI_CODING_AGENT_DIR, { recursive: true });
	state.mesh = {
		id: "local", baseDir: root, registryFile: path.join(root, "registry.jsonl"),
		locksDir: path.join(root, "locks"), socketDirFile: path.join(root, "socket-dir"),
	};
});

afterEach(async () => {
	vi.restoreAllMocks();
	if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
	const socketDir = (await readFile(state.mesh!.socketDirFile, "utf8").catch(() => "")).trim();
	if (socketDir) await rm(socketDir, { recursive: true, force: true });
	await rm(root, { recursive: true, force: true });
});

async function persist(manager: SessionManager): Promise<void> {
	await writeFile(manager.getSessionFile()!, `${[manager.getHeader(), ...manager.getEntries()].map((entry) => JSON.stringify(entry)).join("\n")}\n`);
}

function deferred() {
	let resolve!: () => void;
	const promise = new Promise<void>((done) => { resolve = done; });
	return { promise, resolve };
}

describe("managed TUI session switching", () => {
	it.each<DeliveryMode>(["auto", "follow-up", "steer", "prompt"])("handles TUI input arriving during a remote %s input hook", async (delivery) => {
		vi.spyOn(InteractiveMode.prototype, "run").mockImplementation(async function (this: InteractiveMode) {
			const runtime = (this as unknown as { runtimeHost: AgentSessionRuntime }).runtimeHost;
			const session = runtime.session;
			const [record] = await listManagedSessions(state.mesh!);
			const entered = deferred();
			const resume = deferred();
			let busy = false;
			vi.spyOn(session, "isStreaming", "get").mockImplementation(() => busy);
			const hasHandlers = session.extensionRunner.hasHandlers.bind(session.extensionRunner);
			vi.spyOn(session.extensionRunner, "hasHandlers").mockImplementation((event) => event === "input" || hasHandlers(event));
			vi.spyOn(session.extensionRunner, "emitInput").mockImplementation(async () => {
				entered.resolve();
				await resume.promise;
				return { action: "continue" };
			});
			vi.spyOn(session, "promptTemplates", "get").mockReturnValue([{
				name: "review-template", description: "", content: "Review $@", filePath: path.join(root, "review-template.md"),
				sourceInfo: { path: root, source: "user", scope: "user", origin: "top-level" },
			}]);
			const request = sendToLiveSocket(record.socketPath!, record.rawSessionId!, "/review-template changes", delivery);
			const verdict = delivery === "prompt"
				? expect(request).rejects.toThrow("Agent is already processing")
				: expect(request).resolves.toBeUndefined();
			try {
				await entered.promise;
				busy = true;
				resume.resolve();
				await verdict;
				const queued = delivery === "steer" ? session.getSteeringMessages() : session.getFollowUpMessages();
				expect(queued).toEqual(delivery === "prompt" ? [] : ["Review changes"]);
			} finally {
				resume.resolve();
				await request.catch(() => undefined);
			}
		});
		await cmdRun(parseArgs(["run", "--folder", root]));
	});

	it.each<DeliveryMode>(["auto", "steer", "follow-up"])("dispatches a slash extension command immediately for %s delivery", async (delivery) => {
		vi.spyOn(InteractiveMode.prototype, "run").mockImplementation(async function (this: InteractiveMode) {
			const runtime = (this as unknown as { runtimeHost: AgentSessionRuntime }).runtimeHost;
			const [record] = await listManagedSessions(state.mesh!);
			const handler = vi.fn(async () => undefined);
			vi.spyOn(runtime.session, "isStreaming", "get").mockReturnValue(true);
			vi.spyOn(runtime.session.extensionRunner, "getCommand").mockReturnValue({
				name: "review-command", invocationName: "review-command", handler,
				sourceInfo: { path: root, source: "user", scope: "user", origin: "top-level" },
			});
			await sendToLiveSocket(record.socketPath!, record.rawSessionId!, "/review-command args", delivery);
			expect(handler).toHaveBeenCalledWith("args", expect.anything());
			expect(runtime.session.getSteeringMessages()).toEqual([]);
			expect(runtime.session.getFollowUpMessages()).toEqual([]);
		});
		await cmdRun(parseArgs(["run", "--folder", root]));
	});

	it("keeps the switch/fork block for another request when a completion status write fails", async () => {
		const firstIdle = deferred();
		const secondIdle = deferred();
		let busyWrites = 0;
		vi.spyOn(InteractiveMode.prototype, "run").mockImplementation(async function (this: InteractiveMode) {
			const runtime = (this as unknown as { runtimeHost: AgentSessionRuntime }).runtimeHost;
			vi.spyOn(runtime.session, "prompt").mockImplementation(async (_message, options) => { options?.preflightResult?.("started"); });
			const waiting = vi.spyOn(runtime.session, "waitForIdle").mockResolvedValue(undefined)
				.mockImplementationOnce(() => firstIdle.promise).mockImplementationOnce(() => secondIdle.promise);
			const socket = path.join(root, "requests.sock");
			const first = sendToLiveSocket(socket, runtime.session.sessionId, "one");
			const firstVerdict = expect(first).rejects.toThrow("completion status write failed");
			let second: Promise<void> | undefined;
			try {
				await vi.waitFor(() => expect(waiting).toHaveBeenCalledTimes(1));
				second = sendToLiveSocket(socket, runtime.session.sessionId, "two");
				await vi.waitFor(() => expect(waiting).toHaveBeenCalledTimes(2));
				firstIdle.resolve();
				await firstVerdict;
				expect(await runtime.newSession()).toEqual({ cancelled: true });
				expect(await runtime.fork("unused-entry")).toEqual({ cancelled: true });
			} finally {
				firstIdle.resolve();
				secondIdle.resolve();
				await Promise.allSettled([first, second]);
			}
		});
		await runInteractive({
			cwd: root, socketPath: path.join(root, "requests.sock"), assertSessionAvailable: async () => undefined,
			bindSession: async () => ({
				meshId: "review-session", onMaterialized: async () => undefined,
				onStatus: async (status) => {
					if (status === "busy" && ++busyWrites === 3) throw new Error("completion status write failed");
				},
			}),
		});
	});

	it("gives /new its own managed ID and keeps sends and reads on the same session", async () => {
		vi.spyOn(InteractiveMode.prototype, "run").mockImplementation(async function (this: InteractiveMode) {
			const runtime = (this as unknown as { runtimeHost: AgentSessionRuntime }).runtimeHost;
			const [old] = await listManagedSessions(state.mesh!);
			await runtime.newSession();
			const records = await listManagedSessions(state.mesh!);
			const current = records.find((record) => record.rawSessionId === runtime.session.sessionId);
			expect(current).toBeDefined();
			expect(current!.meshId).not.toBe(old.meshId);
			expect(current!.sessionFile).toBe(runtime.session.sessionFile);
			expect(getCurrentManagedSessionId()).toBe(current!.meshId);
			const released = records.find((record) => record.meshId === old.meshId);
			expect(released!.status).toBe("offline");
			expect(released!.socketPath).toBeUndefined();
			await expect(sendToLiveSocket(current!.socketPath!, old.rawSessionId!, "wrong destination", "prompt")).rejects.toThrow(/no longer active/);
			const prompt = vi.spyOn(AgentSession.prototype, "prompt").mockResolvedValue(undefined);
			await sendToLiveSocket(current!.socketPath!, current!.rawSessionId!, "right destination", "prompt");
			expect(prompt).toHaveBeenCalledWith("right destination", expect.anything());
		});
		await cmdRun(parseArgs(["run", "--folder", root, "--name", "coordinator"]));
		expect(await listManagedSessions(state.mesh!)).toHaveLength(2);
		expect((await listManagedSessions(state.mesh!)).every((record) => record.status === "offline")).toBe(true);
	});

	it("reuses the original managed ID when resuming and preserves each folder", async () => {
		vi.spyOn(InteractiveMode.prototype, "run").mockImplementation(async function (this: InteractiveMode) {
			const runtime = (this as unknown as { runtimeHost: AgentSessionRuntime }).runtimeHost;
			const [original] = await listManagedSessions(state.mesh!);
			const manager = runtime.session.sessionManager;
			await persist(manager);
			await runtime.newSession();
			const secondId = getCurrentManagedSessionId();
			await runtime.switchSession(original.sessionFile);
			expect(getCurrentManagedSessionId()).toBe(original.meshId);
			expect(runtime.session.sessionId).toBe(original.rawSessionId);
			const records = await listManagedSessions(state.mesh!);
			expect(records).toHaveLength(2);
			expect(records.find((record) => record.meshId === secondId)!.status).toBe("offline");
			expect(records.find((record) => record.meshId === original.meshId)).toMatchObject({ status: "running", folder: manager.getCwd() });
		});
		await cmdRun(parseArgs(["run", "--folder", root]));
	});

	it("registers a fork separately and retains the source session", async () => {
		vi.spyOn(InteractiveMode.prototype, "run").mockImplementation(async function (this: InteractiveMode) {
			const runtime = (this as unknown as { runtimeHost: AgentSessionRuntime }).runtimeHost;
			const [original] = await listManagedSessions(state.mesh!);
			const entryId = runtime.session.sessionManager.appendMessage({ role: "user", content: "fork here", timestamp: Date.now() });
			await persist(runtime.session.sessionManager);
			await runtime.fork(entryId, { position: "at" });
			const records = await listManagedSessions(state.mesh!);
			expect(records).toHaveLength(2);
			const current = records.find((record) => record.rawSessionId === runtime.session.sessionId)!;
			expect(current.meshId).not.toBe(original.meshId);
			expect(current.sessionFile).toBe(await realpath(runtime.session.sessionFile!));
			expect(current.labels).toEqual(["team"]);
			expect(records.find((record) => record.meshId === original.meshId)!.status).toBe("offline");
		});
		await cmdRun(parseArgs(["run", "--folder", root, "--label", "team"]));
	});

	it("refuses to resume a session already owned by another TUI without closing the current session", async () => {
		vi.spyOn(InteractiveMode.prototype, "run").mockImplementation(async function (this: InteractiveMode) {
			const runtime = (this as unknown as { runtimeHost: AgentSessionRuntime }).runtimeHost;
			const original = runtime.session;
			const target = SessionManager.create(root);
			const sessionFile = target.getSessionFile()!;
			await writeFile(sessionFile, `${JSON.stringify(target.getHeader())}\n`);
			await registerSession(state.mesh!, { folder: root, sessionFile, rawSessionId: target.getSessionId(), kind: "interactive", status: "running" });
			expect(await runtime.switchSession(sessionFile)).toEqual({ cancelled: true });
			expect(runtime.session).toBe(original);
			expect((await listManagedSessions(state.mesh!)).filter((record) => record.status === "running")).toHaveLength(2);
		});
		await cmdRun(parseArgs(["run", "--folder", root]));
	});

	it("steers socket-started work through the SDK and refuses switching during delivery", async () => {
		vi.spyOn(InteractiveMode.prototype, "run").mockImplementation(async function (this: InteractiveMode) {
			const runtime = (this as unknown as { runtimeHost: AgentSessionRuntime }).runtimeHost;
			const [record] = await listManagedSessions(state.mesh!);
			let busy = false;
			let finish!: () => void;
			let firstDone = false;
			const running = new Promise<void>((resolve) => { finish = resolve; });
			const queued = vi.fn();
			vi.spyOn(runtime.session, "isStreaming", "get").mockImplementation(() => busy);
			vi.spyOn(runtime.session, "waitForIdle").mockImplementation(() => running);
			vi.spyOn(runtime.session, "prompt").mockImplementation(async (message, options) => {
				if (busy) {
					expect(options?.streamingBehavior).toBe("steer");
					queued(message);
					options?.preflightResult?.("queued");
					return;
				}
				busy = true;
				options?.preflightResult?.("started");
				await running;
				busy = false;
			});
			const first = sendToLiveSocket(record.socketPath!, record.rawSessionId!, "long task", "prompt").then(() => { firstDone = true; });
			let second: Promise<void> | undefined;
			try {
				await vi.waitFor(() => expect(busy).toBe(true));
				expect(await runtime.newSession()).toEqual({ cancelled: true });
				second = sendToLiveSocket(record.socketPath!, record.rawSessionId!, "change direction", "steer");
				await vi.waitFor(() => expect(queued).toHaveBeenCalledWith("change direction"));
				expect(firstDone).toBe(false);
			} finally {
				finish();
				await Promise.all([first, second]);
			}
		});
		await cmdRun(parseArgs(["run", "--folder", root]));
	});

	it("keeps the current model and thinking level when starting /new", async () => {
		await writeFile(path.join(process.env.PI_CODING_AGENT_DIR!, "auth.json"), JSON.stringify({ anthropic: { type: "api_key", key: "test-key-with-no-model-calls" } }));
		vi.spyOn(InteractiveMode.prototype, "run").mockImplementation(async function (this: InteractiveMode) {
			const runtime = (this as unknown as { runtimeHost: AgentSessionRuntime }).runtimeHost;
			const model = runtime.session.model;
			const thinking = runtime.session.thinkingLevel;
			await runtime.newSession();
			expect(runtime.session.model).toEqual(model);
			expect(runtime.session.thinkingLevel).toBe(thinking);
		});
		await cmdRun(parseArgs(["run", "--folder", root, "--model", "anthropic/claude-haiku-4-5", "--thinking", "high"]));
	});
});
