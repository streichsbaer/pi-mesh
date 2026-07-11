import { promises as fs } from "node:fs";
import path from "node:path";
import { resolveMesh } from "../mesh.js";
import { normalizeLabels, type SessionSelector } from "../registry.js";
import { DELIVERY_MODES, THINKING_LEVELS, type DeliveryMode, type MeshPaths, type ModelSelection, type ThinkingLevel } from "../types.js";
import { UsageError } from "./errors.js";
import { getRequiredString, getString, getStrings, type ParsedArgs } from "./parser.js";

export async function resolveFolder(value: string | undefined): Promise<string> {
	const folder = path.resolve(value || process.cwd());
	return fs.realpath(folder).catch(() => folder);
}

export function getLabels(args: ParsedArgs): string[] {
	const raw = [...getStrings(args, "label"), ...getStrings(args, "labels")];
	const labels = normalizeLabels(raw);
	if (raw.length && !labels.length) throw new UsageError("--label requires a non-empty value.");
	return labels;
}

export async function getSessionSelector(args: ParsedArgs): Promise<SessionSelector> {
	const folderOption = getString(args, "folder");
	const name = getString(args, "name");
	if (folderOption !== undefined && !folderOption.trim()) throw new UsageError("--folder requires a non-empty value.");
	if (name !== undefined && !name.trim()) throw new UsageError("--name requires a non-empty value.");
	return {
		folder: folderOption ? await resolveFolder(folderOption) : undefined,
		name,
		labels: getLabels(args),
	};
}

export function hasSessionSelectors(selector: SessionSelector): boolean {
	return Boolean(selector.folder || selector.name?.trim() || selector.labels?.length);
}

export function getDelivery(args: ParsedArgs): DeliveryMode {
	const value = getString(args, "delivery", "auto") as DeliveryMode;
	if ((DELIVERY_MODES as readonly string[]).includes(value)) return value;
	throw new UsageError(`Invalid --delivery ${JSON.stringify(value)}. Expected: ${DELIVERY_MODES.join(", ")}.`);
}

function getThinkingLevel(args: ParsedArgs): ThinkingLevel | undefined {
	const value = getRequiredString(args, "thinking");
	if (value === undefined) return undefined;
	if ((THINKING_LEVELS as readonly string[]).includes(value)) return value as ThinkingLevel;
	throw new UsageError(`Invalid --thinking ${JSON.stringify(value)}. Expected: ${THINKING_LEVELS.join(", ")}.`);
}

export function getModelSelection(args: ParsedArgs): ModelSelection | undefined {
	const provider = getRequiredString(args, "provider")?.trim();
	const model = getRequiredString(args, "model")?.trim();
	const thinkingLevel = getThinkingLevel(args);
	if (provider === "") throw new UsageError("--provider requires a non-empty value.");
	if (model === "") throw new UsageError("--model requires a non-empty value.");
	if (provider && !model) throw new UsageError("--provider requires --model.");
	if (!provider && !model && !thinkingLevel) return undefined;
	return { provider, model, thinkingLevel };
}

export async function validateCliModelSelection(folder: string, modelSelection: ModelSelection | undefined): Promise<ModelSelection | undefined> {
	if (!modelSelection) return undefined;
	const { validateModelSelection } = await import("../pi-runner.js");
	try {
		return await validateModelSelection({ cwd: folder, modelSelection });
	} catch (error) {
		throw new UsageError(error instanceof Error ? error.message : String(error));
	}
}

export async function getMesh(): Promise<MeshPaths> {
	return resolveMesh();
}
