import { mkdir, mkdtemp, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import * as packageApi from "../src/index.js";
import { loadSessionData, searchSessions } from "../src/pi-session-parser.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
	const dir = await mkdtemp(path.join(tmpdir(), "pi-mesh-search-"));
	tempDirs.push(dir);
	return dir;
}

async function writeSession(root: string, input: { id: string; cwd: string; prompt: string; modifiedAt: number }): Promise<string> {
	const file = path.join(root, `2025-01-01T00-00-00-000Z_${input.id}.jsonl`);
	await writeFile(file, `${JSON.stringify({ type: "session", id: input.id, cwd: input.cwd, timestamp: new Date(input.modifiedAt).toISOString() })}\n${JSON.stringify({
		type: "message",
		id: `${input.id}-user`,
		parentId: null,
		timestamp: new Date(input.modifiedAt).toISOString(),
		message: { role: "user", content: input.prompt },
	})}\n`, "utf8");
	await utimes(file, input.modifiedAt / 1000, input.modifiedAt / 1000);
	return file;
}

afterEach(async () => {
	await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("session search", () => {
	it("filters managed and folder-mismatched sessions before applying the result limit", async () => {
		const root = await makeTempDir();
		const sessionsRoot = path.join(root, "sessions");
		const wantedFolder = path.join(root, "wanted");
		const otherFolder = path.join(root, "other");
		const folderAlias = path.join(root, "wanted-alias");
		await Promise.all([mkdir(sessionsRoot), mkdir(wantedFolder), mkdir(otherFolder)]);
		await symlink(wantedFolder, folderAlias, process.platform === "win32" ? "junction" : "dir");

		const now = Date.now();
		const managedId = "11111111-1111-4111-8111-111111111111";
		await writeSession(sessionsRoot, { id: managedId, cwd: wantedFolder, prompt: "matching prompt", modifiedAt: now });
		const managedPath = await writeSession(sessionsRoot, {
			id: "22222222-2222-4222-8222-222222222222",
			cwd: wantedFolder,
			prompt: "matching prompt",
			modifiedAt: now - 1000,
		});
		await writeSession(sessionsRoot, { id: "33333333-3333-4333-8333-333333333333", cwd: otherFolder, prompt: "matching prompt", modifiedAt: now - 2000 });
		const expected = await writeSession(sessionsRoot, {
			id: "44444444-4444-4444-8444-444444444444",
			cwd: folderAlias,
			prompt: "matching prompt",
			modifiedAt: now - 3000,
		});

		const results = await searchSessions({
			sessionRoot: sessionsRoot,
			registryRoots: [],
			query: "matching prompt",
			folder: wantedFolder,
			excludeRawSessionIds: [managedId],
			excludePaths: [managedPath],
			limit: 1,
		});

		expect(results.map((item) => item.path)).toEqual([expected]);
	});

	it("keeps fuzzy discovery explicit and resolves session data exactly", async () => {
		const root = await makeTempDir();
		const sessionId = "55555555-5555-4555-8555-555555555555";
		await writeSession(root, { id: sessionId, cwd: root, prompt: "unique fuzzy phrase", modifiedAt: Date.now() });

		expect("resolveSessionSpec" in packageApi).toBe(false);
		await expect(loadSessionData("unique fuzzy phrase", { sessionRoot: root, registryRoots: [] }))
			.rejects.toThrow("No Pi session found with exact ID or path");
		await expect(loadSessionData(sessionId, { sessionRoot: root, registryRoots: [] })).resolves.toMatchObject({
			session: { rawSessionId: sessionId },
		});
	});
});
