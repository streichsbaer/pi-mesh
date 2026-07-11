import {
	createAgentSessionServices,
	resolveModelScopeWithDiagnostics,
	type AgentSessionServices,
} from "@earendil-works/pi-coding-agent";
import type { ThinkingLevel } from "./types.js";

type PiModel = ReturnType<AgentSessionServices["modelRegistry"]["getAll"]>[number];

export type ModelListServices = Pick<AgentSessionServices, "cwd" | "diagnostics" | "modelRegistry" | "settingsManager">;

export interface ListModelsOptions {
	cwd: string;
	search?: string;
	includeUnauthenticated?: boolean;
	scopedOnly?: boolean;
}

export interface ListedModel {
	provider: string;
	model: string;
	ref: string;
	name?: string;
	available: boolean;
	scoped: boolean;
	matchedScopedPatterns: string[];
	default: boolean;
	contextWindow: number;
	maxTokens: number;
	thinking: boolean;
	images: boolean;
}

export interface ModelListResult {
	ok: true;
	folder: string;
	search?: string;
	includeUnauthenticated: boolean;
	scopedOnly: boolean;
	enabledModelPatterns: string[];
	defaultModel?: {
		provider?: string;
		model?: string;
		thinkingLevel?: ThinkingLevel;
	};
	diagnostics: Array<{ type: string; message: string; pattern?: string }>;
	models: ListedModel[];
}

function formatModelRef(model: PiModel): string {
	return `${model.provider}/${model.id}`;
}

function modelKey(model: Pick<ListedModel, "provider" | "model">): string {
	return `${model.provider}\0${model.model}`;
}

function matchesSearch(model: ListedModel, search: string | undefined): boolean {
	if (!search) return true;
	const lower = search.toLowerCase();
	return [model.provider, model.model, model.ref, model.name]
		.filter(Boolean)
		.some((value) => String(value).toLowerCase().includes(lower));
}

export async function listModelsFromServices(services: ModelListServices, options: ListModelsOptions): Promise<ModelListResult> {
	const allModels = services.modelRegistry.getAll();
	const availableModels = services.modelRegistry.getAvailable();
	const availableKeys = new Set(availableModels.map((model) => modelKey({ provider: model.provider, model: model.id })));
	const enabledModelPatterns = services.settingsManager.getEnabledModels() ?? [];
	const defaultProvider = services.settingsManager.getDefaultProvider();
	const defaultModel = services.settingsManager.getDefaultModel();
	const defaultThinkingLevel = services.settingsManager.getDefaultThinkingLevel();
	const scopedMatches = new Map<string, string[]>();

	const diagnostics = [...services.diagnostics];
	for (const pattern of enabledModelPatterns) {
		const resolved = await resolveModelScopeWithDiagnostics([pattern], services.modelRegistry);
		diagnostics.push(...resolved.diagnostics);
		for (const { model } of resolved.scopedModels) {
			const key = modelKey({ provider: model.provider, model: model.id });
			scopedMatches.set(key, [...(scopedMatches.get(key) ?? []), pattern]);
		}
	}

	const sourceModels = options.includeUnauthenticated ? allModels : availableModels;
	const rows = sourceModels
		.map<ListedModel>((model) => {
			const key = modelKey({ provider: model.provider, model: model.id });
			const matchedScopedPatterns = scopedMatches.get(key) ?? [];
			return {
				provider: model.provider,
				model: model.id,
				ref: formatModelRef(model),
				name: model.name,
				available: availableKeys.has(key),
				scoped: matchedScopedPatterns.length > 0,
				matchedScopedPatterns,
				default: model.provider === defaultProvider && model.id === defaultModel,
				contextWindow: model.contextWindow,
				maxTokens: model.maxTokens,
				thinking: Boolean(model.reasoning),
				images: model.input.includes("image"),
			};
		})
		.filter((model) => !options.scopedOnly || model.scoped)
		.filter((model) => matchesSearch(model, options.search))
		.sort((a, b) => a.provider.localeCompare(b.provider) || a.model.localeCompare(b.model));

	const loadError = services.modelRegistry.getError();
	if (loadError) diagnostics.push({ type: "warning", message: `errors loading models.json: ${loadError}` });
	if (options.scopedOnly && enabledModelPatterns.length === 0) {
		diagnostics.push({ type: "info", message: "No Pi enabledModels patterns are configured for this folder." });
	}

	return {
		ok: true,
		folder: services.cwd,
		search: options.search,
		includeUnauthenticated: Boolean(options.includeUnauthenticated),
		scopedOnly: Boolean(options.scopedOnly),
		enabledModelPatterns,
		defaultModel: defaultProvider || defaultModel || defaultThinkingLevel
			? { provider: defaultProvider, model: defaultModel, thinkingLevel: defaultThinkingLevel }
			: undefined,
		diagnostics,
		models: rows,
	};
}

export async function listModels(options: ListModelsOptions): Promise<ModelListResult> {
	return listModelsFromServices(await createAgentSessionServices({ cwd: options.cwd }), options);
}

function formatTokenCount(count: number): string {
	if (count >= 1_000_000) {
		const millions = count / 1_000_000;
		return millions % 1 === 0 ? `${millions}M` : `${millions.toFixed(1)}M`;
	}
	if (count >= 1_000) {
		const thousands = count / 1_000;
		return thousands % 1 === 0 ? `${thousands}K` : `${thousands.toFixed(1)}K`;
	}
	return String(count);
}

function pad(value: string, width: number): string {
	return value.padEnd(width);
}

export function printModelList(result: ModelListResult): void {
	for (const diagnostic of result.diagnostics) {
		const prefix = diagnostic.type === "error" ? "Error" : diagnostic.type === "warning" ? "Warning" : "Info";
		console.error(`${prefix}: ${diagnostic.message}`);
	}
	if (!result.models.length) {
		console.log(result.search ? `No models matching ${JSON.stringify(result.search)}` : "No models found");
		return;
	}

	const rows = result.models.map((model) => ({
		provider: model.provider,
		model: model.model,
		available: model.available ? "yes" : "no",
		scoped: model.scoped ? "yes" : "no",
		default: model.default ? "yes" : "no",
		context: formatTokenCount(model.contextWindow),
		maxOut: formatTokenCount(model.maxTokens),
		thinking: model.thinking ? "yes" : "no",
		images: model.images ? "yes" : "no",
	}));
	const headers = {
		provider: "provider",
		model: "model",
		available: "auth",
		scoped: "scoped",
		default: "default",
		context: "context",
		maxOut: "max-out",
		thinking: "thinking",
		images: "images",
	};
	type Column = keyof typeof headers;
	const order = Object.keys(headers) as Column[];
	const widths = Object.fromEntries(
		order.map((key) => [key, Math.max(headers[key].length, ...rows.map((row) => row[key].length))]),
	) as Record<Column, number>;
	const formatRow = (row: Record<Column, string>) => order.map((key) => pad(row[key], widths[key])).join("  ");

	console.log(formatRow(headers));
	for (const row of rows) console.log(formatRow(row));
}
