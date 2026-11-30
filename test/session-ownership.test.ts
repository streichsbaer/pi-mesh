import { spawn } from "node:child_process";
import { once } from "node:events";
import { access, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MeshPaths } from "../src/types.js";
import { cmdSend } from "../src/cli/commands/send.js";
import { cmdSpawn } from "../src/cli/commands/lifecycle.js";
import { parseArgs } from "../src/cli/parser.js";
import { assertNotAlreadyActive, refreshStaleManagedSessions, registerSession } from "../src/cli/managed.js";
import { deliverToManagedSession } from "../src/cli/delivery.js";
import { deleteManagedSession, findManagedSessionById, lockPathFor, upsertManagedSession } from "../src/registry.js";
import { withDirectoryLock } from "../src/lock.js";

const state = vi.hoisted(() => ({
	mesh: undefined as MeshPaths | undefined,
	createPersistentSession: vi.fn(),
	runHeadlessTurn: vi.fn(),
}));

vi.mock("../src/cli/context.js", async (importOriginal) => ({
	...await importOriginal<typeof import("../src/cli/context.js")>(),
	getMesh: async () => state.mesh!,
}));
vi.mock("../src/pi-runner.js", async () => ({
	createPersistentSession: state.createPersistentSession,
	runHeadlessTurn: state.runHeadlessTurn,
	runInteractive: vi.fn(),
	sendToLiveSocket: (await import("../src/live-socket.js")).sendToLiveSocket,
}));

let root: string;

beforeEach(async () => {
	root = await mkdtemp(path.join(tmpdir(), "pi-mesh-ownership-"));
	state.mesh = {
		id: "local", baseDir: root, registryFile: path.join(root, "registry.jsonl"),
		locksDir: path.join(root, "locks"), socketDirFile: path.join(root, "socket-dir"),
	};
	state.createPersistentSession.mockReset().mockResolvedValue({ sessionFile: path.join(root, "worker.jsonl"), rawSessionId: "worker-raw" });
	state.runHeadlessTurn.mockReset().mockResolvedValue({ sessionFile: path.join(root, "worker.jsonl"), rawSessionId: "worker-raw" });
	vi.spyOn(console, "log").mockImplementation(() => undefined);
});

afterEach(async () => {
	vi.restoreAllMocks();
	await rm(root, { recursive: true, force: true });
});

async function worker() {
	const sessionFile = path.join(root, "worker.jsonl");
	await writeFile(sessionFile, "");
	return registerSession(state.mesh!, { folder: root, sessionFile, rawSessionId: "worker-raw", kind: "sleeping", status: "offline" });
}

async function crashedSocket(socketPath: string): Promise<number> {
	const child = spawn(process.execPath, ["--input-type=module", "-e", 'import net from "node:net"; net.createServer().listen(process.argv[1], () => process.send("ready"));', socketPath], {
		stdio: ["ignore", "ignore", "pipe", "ipc"],
	});
	try {
		await once(child, "message");
	} finally {
		const exited = once(child, "exit");
		child.kill("SIGKILL");
		await exited;
	}
	await access(socketPath);
	return child.pid!;
}

describe("managed session ownership", () => {
	it.each([
		{ operation: "discovery", status: "error" },
		{ operation: "send", status: "error" },
		{ operation: "discovery", status: "offline" },
	] as const)("recovers a $status TUI after a crash through $operation", async ({ operation, status }) => {
		const record = await worker();
		const socketPath = path.join(root, "crashed.sock");
		const pid = await crashedSocket(socketPath);
		await upsertManagedSession(state.mesh!, { ...record, status, pid, socketPath, lastError: "delivery failed" });
		if (operation === "discovery") {
			const [refreshed] = await refreshStaleManagedSessions(state.mesh!);
			expect(refreshed.status).toBe("offline");
			expect(refreshed.pid).toBeUndefined();
			expect(refreshed.socketPath).toBeUndefined();
			await expect(assertNotAlreadyActive(refreshed, "attaching it again")).resolves.toBeUndefined();
		} else {
			const delivered = await deliverToManagedSession(state.mesh!, record.meshId, "recover", "auto");
			expect(delivered.delivery).toBe("wake");
			expect(state.runHeadlessTurn).toHaveBeenCalledTimes(1);
		}
		await expect(access(socketPath)).rejects.toMatchObject({ code: "ENOENT" });
	});

	it("preserves a failed headless turn with no stale ownership evidence", async () => {
		const record = await worker();
		await upsertManagedSession(state.mesh!, { ...record, status: "error", lastError: "provider rejected the request" });
		expect(await refreshStaleManagedSessions(state.mesh!)).toContainEqual(expect.objectContaining({ status: "error", lastError: "provider rejected the request" }));
	});

	it("refuses to wake a live TUI whose socket is not ready", async () => {
		const record = await worker();
		await upsertManagedSession(state.mesh!, { ...record, status: "starting", pid: process.pid, socketPath: path.join(root, "not-ready.sock") });
		await expect(cmdSend(parseArgs(["send", record.meshId, "hello"]))).rejects.toThrow(/already active/);
		expect(state.runHeadlessTurn).not.toHaveBeenCalled();
	});

	it("rechecks ownership after waiting for another operation", async () => {
		const record = await worker();
		let verdict: Promise<void>;
		await withDirectoryLock(lockPathFor(state.mesh!, record.meshId), async () => {
			verdict = expect(cmdSend(parseArgs(["send", record.meshId, "hello"]))).rejects.toThrow(/already active/);
			await new Promise((resolve) => setTimeout(resolve, 30));
			await upsertManagedSession(state.mesh!, { ...record, status: "running", pid: process.pid });
		});
		await verdict!;
		expect(state.runHeadlessTurn).not.toHaveBeenCalled();
	});

	it("does not resurrect a session deleted while a send waits", async () => {
		const record = await worker();
		let verdict: Promise<void>;
		await withDirectoryLock(lockPathFor(state.mesh!, record.meshId), async () => {
			verdict = expect(cmdSend(parseArgs(["send", record.meshId, "hello"]))).rejects.toThrow(/deleted|No managed session/);
			await new Promise((resolve) => setTimeout(resolve, 30));
			await deleteManagedSession(state.mesh!, record.meshId);
		});
		await verdict!;
		expect(state.runHeadlessTurn).not.toHaveBeenCalled();
		expect(await findManagedSessionById(state.mesh!, record.meshId)).toBeUndefined();
	});

	it("keeps a headless turn busy during discovery", async () => {
		const record = await worker();
		state.runHeadlessTurn.mockImplementationOnce(async () => {
			expect(await refreshStaleManagedSessions(state.mesh!)).toContainEqual(expect.objectContaining({ meshId: record.meshId, status: "busy", pid: process.pid }));
			return { sessionFile: record.sessionFile, rawSessionId: record.rawSessionId };
		});
		await cmdSend(parseArgs(["send", record.meshId, "hello"]));
	});

	it("locks and publishes the PID for the initial spawned turn", async () => {
		state.runHeadlessTurn.mockImplementationOnce(async () => {
			const [record] = await refreshStaleManagedSessions(state.mesh!);
			expect(record).toMatchObject({ status: "busy", pid: process.pid });
			await expect(access(path.join(lockPathFor(state.mesh!, record.meshId), "owner.json"))).resolves.toBeUndefined();
			return { sessionFile: record.sessionFile, rawSessionId: record.rawSessionId };
		});
		await cmdSpawn(parseArgs(["spawn", "--folder", root, "--prompt", "hello"]));
	});

	it("rechecks a stale discovery snapshot under the session lock", async () => {
		const record = await worker();
		await upsertManagedSession(state.mesh!, { ...record, status: "starting" });
		let refresh!: ReturnType<typeof refreshStaleManagedSessions>;
		await withDirectoryLock(lockPathFor(state.mesh!, record.meshId), async () => {
			refresh = refreshStaleManagedSessions(state.mesh!);
			await new Promise((resolve) => setTimeout(resolve, 30));
			await upsertManagedSession(state.mesh!, { ...record, status: "running", pid: process.pid });
		});
		expect(await refresh).toContainEqual(expect.objectContaining({ meshId: record.meshId, status: "running", pid: process.pid }));
	});
});
