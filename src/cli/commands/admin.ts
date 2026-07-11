import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expandHome, homeDir } from "../../utils.js";
import { resolveFolder } from "../context.js";
import { commandUsage } from "../contract.js";
import { UsageError } from "../errors.js";
import { getBool, getRequiredString, type ParsedArgs } from "../parser.js";

async function readPackageInfo(): Promise<{ name: string; version: string; packageJson: string }> {
	const packageJson = fileURLToPath(new URL("../../../package.json", import.meta.url));
	const raw = await fs.readFile(packageJson, "utf8");
	const parsed = JSON.parse(raw) as { name?: unknown; version?: unknown };
	return {
		name: typeof parsed.name === "string" ? parsed.name : "pi-mesh",
		version: typeof parsed.version === "string" ? parsed.version : "unknown",
		packageJson,
	};
}

export async function cmdVersion(asJson: boolean): Promise<void> {
	const info = await readPackageInfo();
	if (asJson) console.log(JSON.stringify({ ok: true, ...info }, null, 2));
	else console.log(`${info.name} ${info.version}`);
}

async function directoryExists(dir: string): Promise<boolean> {
	try {
		return (await fs.stat(dir)).isDirectory();
	} catch {
		return false;
	}
}

function bundledSkillDir(): string {
	return fileURLToPath(new URL("../../../skills/pi-mesh", import.meta.url));
}

function isPathInside(child: string, parent: string): boolean {
	const relative = path.relative(parent, child);
	return Boolean(relative) && !relative.startsWith("..") && !path.isAbsolute(relative);
}

async function installSkillCopy(sourceDir: string, targetDir: string): Promise<"installed" | "source"> {
	const resolvedSource = path.resolve(sourceDir);
	const resolvedTarget = path.resolve(targetDir);
	if (resolvedSource === resolvedTarget) return "source";
	if (isPathInside(resolvedTarget, resolvedSource)) throw new UsageError(`Refusing to install skill inside its bundled source directory: ${targetDir}`);
	await fs.mkdir(path.dirname(targetDir), { recursive: true });
	await fs.rm(targetDir, { recursive: true, force: true });
	await fs.cp(sourceDir, targetDir, { recursive: true });
	return "installed";
}

export async function cmdSetup(parsed: ParsedArgs): Promise<void> {
	if (parsed.positionals[1] !== "skill") throw new UsageError(`Usage: ${commandUsage(["setup", "skill"])}`);
	const folderOption = getRequiredString(parsed, "folder");
	const sourceDir = bundledSkillDir();
	try {
		await fs.access(path.join(sourceDir, "SKILL.md"));
	} catch {
		throw new Error(`Bundled pi-mesh skill not found at ${sourceDir}`);
	}

	const roots = folderOption
		? [path.resolve(expandHome(folderOption))]
		: [path.join(homeDir(), ".agents", "skills")];
	const claudeDir = path.join(homeDir(), ".claude");
	if (!folderOption && await directoryExists(claudeDir)) roots.push(path.join(claudeDir, "skills"));

	console.log(folderOption ? `Installing pi-mesh Agent Skill into ${roots[0]}...` : "Installing pi-mesh as a global Agent Skill...");
	for (const root of roots) {
		const targetDir = path.join(root, "pi-mesh");
		const status = await installSkillCopy(sourceDir, targetDir);
		console.log(`✓ ${targetDir}${status === "source" ? " (already the bundled source)" : ""}`);
	}
	if (!folderOption) console.log("Run `pi-mesh setup skill` again after upgrading pi-mesh to refresh the installed skill.");
}

export async function cmdModels(parsed: ParsedArgs): Promise<void> {
	const subcommand = parsed.positionals[1] || "list";
	if (subcommand !== "list") throw new UsageError(`Unknown models subcommand: ${subcommand}`);
	const folder = await resolveFolder(getRequiredString(parsed, "folder") || process.cwd());
	const search = parsed.positionals.slice(2).join(" ").trim() || undefined;
	const { listModels, printModelList } = await import("../../model-list.js");
	const result = await listModels({
		cwd: folder,
		search,
		includeUnauthenticated: getBool(parsed, "include-unauthenticated"),
		scopedOnly: getBool(parsed, "scoped"),
	});
	if (getBool(parsed, "json")) console.log(JSON.stringify(result, null, 2));
	else printModelList(result);
}
