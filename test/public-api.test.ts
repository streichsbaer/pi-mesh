import { describe, expect, it } from "vitest";
import * as publicApi from "../src/index.js";
import type {
	AgentMessageLike,
	ContentPartLike,
	DeliveryMode,
	ManagedSessionKind,
	ManagedSessionRecord,
	ManagedSessionStatus,
	MeshPaths,
	ModelSelection,
	SessionData,
	SessionSearchOptions,
	SessionSelector,
	SessionSummary,
	ThinkingLevel,
	ToolInvocation,
	TranscriptEntry,
	TranscriptEvent,
	TranscriptHeader,
	Turn,
} from "../src/index.js";

type PublicTypeSurface =
	| AgentMessageLike
	| ContentPartLike
	| DeliveryMode
	| ManagedSessionKind
	| ManagedSessionRecord
	| ManagedSessionStatus
	| MeshPaths
	| ModelSelection
	| SessionData
	| SessionSearchOptions
	| SessionSelector
	| SessionSummary
	| ThinkingLevel
	| ToolInvocation
	| TranscriptEntry
	| TranscriptEvent
	| TranscriptHeader
	| Turn;

const typeSurfaceCompiles: PublicTypeSurface | undefined = undefined;

describe("public package API", () => {
	it("exports only the documented runtime surface", () => {
		expect(typeSurfaceCompiles).toBeUndefined();
		expect(Object.keys(publicApi).sort()).toEqual([
			"DELIVERY_MODES",
			"THINKING_LEVELS",
			"filterManagedSessions",
			"findManagedSessionById",
			"listManagedSessions",
			"loadSessionData",
			"loadSessionDataForSession",
			"resolveExactSessionSpec",
			"resolveMesh",
			"searchSessions",
		]);
	});
});
