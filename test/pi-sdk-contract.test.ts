import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	createAgentSessionFromServices,
	createAgentSessionRuntime,
	createAgentSessionServices,
	getAgentDir,
	InteractiveMode,
	resolveCliModel,
	resolveModelScopeWithDiagnostics,
	SessionManager,
} from "@earendil-works/pi-coding-agent";
import { resolveRequestedModelSelection } from "../src/model-selection.js";

const tempDirs: string[] = [];
const originalAgentDir = process.env.PI_CODING_AGENT_DIR;

afterEach(async () => {
	if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
	await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function tempProject() {
	const root = await mkdtemp(path.join(tmpdir(), "pi-mesh-sdk-contract-"));
	tempDirs.push(root);
	const cwd = path.join(root, "project");
	const agentDir = path.join(root, "agent");
	await mkdir(cwd, { recursive: true });
	await mkdir(agentDir, { recursive: true });
	process.env.PI_CODING_AGENT_DIR = agentDir;
	return { cwd, agentDir };
}

describe("Pi SDK contract", () => {
	it("exports the public runtime/session APIs used by pi-mesh", () => {
		expect(typeof createAgentSessionServices).toBe("function");
		expect(typeof createAgentSessionFromServices).toBe("function");
		expect(typeof createAgentSessionRuntime).toBe("function");
		expect(typeof getAgentDir).toBe("function");
		expect(typeof InteractiveMode).toBe("function");
		expect(typeof resolveCliModel).toBe("function");
		expect(typeof resolveModelScopeWithDiagnostics).toBe("function");
		expect(typeof SessionManager.create).toBe("function");
		expect(typeof SessionManager.open).toBe("function");
	});

	it("creates cwd-scoped services with the model runtime/settings methods pi-mesh relies on", async () => {
		const { cwd, agentDir } = await tempProject();

		expect(getAgentDir()).toBe(agentDir);
		const services = await createAgentSessionServices({ cwd });

		expect(services.cwd).toBe(cwd);
		expect(Array.isArray(services.diagnostics)).toBe(true);
		expect(typeof services.modelRuntime.getModels).toBe("function");
		expect(typeof services.modelRuntime.getAvailable).toBe("function");
		expect(typeof services.modelRuntime.getModel).toBe("function");
		expect(typeof services.modelRuntime.hasConfiguredAuth).toBe("function");
		expect(typeof services.modelRuntime.settleCredentialWrites).toBe("function");
		expect(Array.isArray(services.modelRuntime.getModels())).toBe(true);
		expect(Array.isArray(await services.modelRuntime.getAvailable())).toBe(true);
		expect(typeof services.settingsManager.getEnabledModels).toBe("function");
		expect(typeof services.settingsManager.getDefaultProvider).toBe("function");
		expect(typeof services.settingsManager.getDefaultModel).toBe("function");
		expect(typeof services.settingsManager.getDefaultThinkingLevel).toBe("function");
	});

	it("resolves provider-authenticated models and async model scopes through ModelRuntime", async () => {
		const { cwd, agentDir } = await tempProject();
		await writeFile(path.join(agentDir, "auth.json"), JSON.stringify({ anthropic: { type: "api_key", key: "test-key-with-no-provider-requests" } }));
		const services = await createAgentSessionServices({ cwd });
		try {
			const runtime = services.modelRuntime;
			expect(runtime.hasConfiguredAuth("anthropic")).toBe(true);
			const selection = resolveRequestedModelSelection(runtime, { model: "anthropic/claude-haiku-4-5" });
			expect(selection.model).toMatchObject({ provider: "anthropic", id: "claude-haiku-4-5" });
			expect(await runtime.getAvailable()).toContainEqual(selection.model);
			const scope = await resolveModelScopeWithDiagnostics(["anthropic/*haiku*"], runtime);
			expect(scope.scopedModels.map((item) => item.model)).toContainEqual(selection.model);
		} finally {
			await services.modelRuntime.settleCredentialWrites();
		}
	});
});
