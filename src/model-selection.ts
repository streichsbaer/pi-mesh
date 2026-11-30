import { resolveCliModel, type createAgentSession, type SessionManager } from "@earendil-works/pi-coding-agent";
import { THINKING_LEVELS, type ModelSelection, type ThinkingLevel } from "./types.js";
import { isThinkingLevel } from "./model-selection-input.js";

export { isThinkingLevel, mergeModelSelection, splitModelThinking } from "./model-selection-input.js";

type AgentSessionInstance = Awaited<ReturnType<typeof createAgentSession>>["session"];
type ModelRuntime = AgentSessionInstance["modelRuntime"];
type PiModel = ReturnType<ModelRuntime["getModels"]>[number];

export interface SessionContextSnapshot {
	messages: unknown[];
	model: { provider: string; modelId: string } | null;
	thinkingLevel: string;
	hasThinkingEntry: boolean;
}

export interface ResolvedModelSelection {
	model?: PiModel;
	thinkingLevel?: ThinkingLevel;
	warning?: string;
	explicitModel: boolean;
	explicitThinking: boolean;
}

export function hasModelSelection(selection: ModelSelection | undefined): selection is ModelSelection {
	return Boolean(selection?.provider || selection?.model || selection?.thinkingLevel);
}

export function formatModelRef(model: { provider: string; id: string }): string {
	return `${model.provider}/${model.id}`;
}

export function modelMatches(model: { provider: string; id: string } | undefined, other: { provider: string; id: string }): boolean {
	return model?.provider === other.provider && model.id === other.id;
}

export function resolveRequestedModelSelection(modelRuntime: ModelRuntime, selection: ModelSelection | undefined): ResolvedModelSelection {
	const provider = selection?.provider?.trim();
	const modelInput = selection?.model?.trim();
	if (provider && !modelInput) throw new Error("--provider requires --model.");

	const requestedThinking = selection?.thinkingLevel;
	if (requestedThinking !== undefined && !isThinkingLevel(String(requestedThinking))) {
		throw new Error(`Invalid --thinking ${JSON.stringify(requestedThinking)}. Expected: ${THINKING_LEVELS.join(", ")}.`);
	}
	if (!modelInput) {
		return {
			explicitModel: false,
			explicitThinking: requestedThinking !== undefined,
			thinkingLevel: requestedThinking,
		};
	}

	const resolved = resolveCliModel({
		cliProvider: provider,
		cliModel: modelInput,
		cliThinking: requestedThinking,
		modelRuntime,
	});
	if (resolved.error) throw new Error(resolved.error);
	if (!resolved.model) throw new Error("--model requires a non-empty value.");
	if (!modelRuntime.hasConfiguredAuth(resolved.model.provider)) {
		throw new Error(`No API key/auth configured for ${formatModelRef(resolved.model)}.`);
	}

	return {
		model: resolved.model,
		thinkingLevel: requestedThinking ?? resolved.thinkingLevel,
		warning: resolved.warning,
		explicitModel: true,
		explicitThinking: requestedThinking !== undefined || resolved.thinkingLevel !== undefined,
	};
}

export function getSessionContextSnapshot(sessionManager: SessionManager): SessionContextSnapshot {
	const context = sessionManager.buildSessionContext();
	return {
		messages: context.messages,
		model: context.model,
		thinkingLevel: context.thinkingLevel,
		hasThinkingEntry: sessionManager.getBranch().some((entry) => entry.type === "thinking_level_change"),
	};
}

export function restoreModelFromSession(modelRuntime: ModelRuntime, snapshot: SessionContextSnapshot): PiModel | undefined {
	if (!snapshot.model) return undefined;
	const model = modelRuntime.getModel(snapshot.model.provider, snapshot.model.modelId);
	return model && modelRuntime.hasConfiguredAuth(model.provider) ? model : undefined;
}

export function resolveSessionModelSelection(
	modelRuntime: ModelRuntime,
	snapshot: SessionContextSnapshot,
	selection: ModelSelection | undefined,
): ResolvedModelSelection {
	const resolved = resolveRequestedModelSelection(modelRuntime, selection);
	if (!resolved.model && !resolved.explicitModel) resolved.model = restoreModelFromSession(modelRuntime, snapshot);
	if (!resolved.thinkingLevel && !resolved.explicitThinking && snapshot.hasThinkingEntry && isThinkingLevel(snapshot.thinkingLevel)) {
		resolved.thinkingLevel = snapshot.thinkingLevel;
	}
	return resolved;
}

export function persistThinkingLevelIfNeeded(session: AgentSessionInstance, thinkingLevel: ThinkingLevel): void {
	if (session.thinkingLevel !== thinkingLevel) {
		session.setThinkingLevel(thinkingLevel);
		return;
	}
	if (session.sessionManager.buildSessionContext().thinkingLevel !== thinkingLevel) {
		session.sessionManager.appendThinkingLevelChange(thinkingLevel);
	}
}

export async function persistExplicitSelectionIfNeeded(
	session: AgentSessionInstance,
	snapshot: SessionContextSnapshot,
	resolved: ResolvedModelSelection,
): Promise<void> {
	const hadMessages = snapshot.messages.length > 0;
	if (hadMessages && resolved.explicitModel && resolved.model) {
		const saved = snapshot.model;
		if (!saved || saved.provider !== resolved.model.provider || saved.modelId !== resolved.model.id) {
			await session.setModel(resolved.model);
		}
	}

	if (hadMessages && resolved.explicitThinking && resolved.thinkingLevel && snapshot.thinkingLevel !== resolved.thinkingLevel) {
		persistThinkingLevelIfNeeded(session, resolved.thinkingLevel);
	}
}
