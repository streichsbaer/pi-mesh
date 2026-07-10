import { THINKING_LEVELS, type ModelSelection, type ThinkingLevel } from "./types.js";

export function isThinkingLevel(value: string | undefined): value is ThinkingLevel {
	return typeof value === "string" && (THINKING_LEVELS as readonly string[]).includes(value);
}

export function splitModelThinking(modelRef: string): { modelRef: string; thinkingLevel?: ThinkingLevel } {
	const colonIndex = modelRef.lastIndexOf(":");
	if (colonIndex > 0) {
		const suffix = modelRef.slice(colonIndex + 1);
		if (isThinkingLevel(suffix)) return { modelRef: modelRef.slice(0, colonIndex), thinkingLevel: suffix };
	}
	return { modelRef };
}

function modelRefHasThinkingSuffix(modelRef: string | undefined): boolean {
	return Boolean(modelRef && splitModelThinking(modelRef).thinkingLevel);
}

export function mergeModelSelection(base: ModelSelection | undefined, override: ModelSelection | undefined): ModelSelection | undefined {
	if (!base) return override;
	if (!override) return base;
	if (!override.model && !override.provider) return { ...base, thinkingLevel: override.thinkingLevel ?? base.thinkingLevel };
	return {
		provider: override.provider,
		model: override.model,
		thinkingLevel: override.thinkingLevel ?? (modelRefHasThinkingSuffix(override.model) ? undefined : base.thinkingLevel),
	};
}
