import type { ManagedSessionRecord } from "../types.js";

export function printManagedSession(record: ManagedSessionRecord, verbose = false): void {
	console.log(`${record.meshId} · ${record.name || "[unnamed]"} · ${record.kind} · ${record.status}`);
	console.log(`  folder: ${record.folder}`);
	console.log(`  labels: ${record.labels?.length ? record.labels.join(", ") : "[none]"}`);
	if (verbose) {
		console.log(`  sessionFile: ${record.sessionFile}`);
		if (record.socketPath) console.log(`  socket: ${record.socketPath}`);
		if (record.pendingModelSelection) {
			const model = record.pendingModelSelection.model
				? `${record.pendingModelSelection.provider ? `${record.pendingModelSelection.provider}/` : ""}${record.pendingModelSelection.model}`
				: undefined;
			console.log(`  pendingModel: ${[model, record.pendingModelSelection.thinkingLevel && `thinking=${record.pendingModelSelection.thinkingLevel}`].filter(Boolean).join(" ")}`);
		}
		console.log(`  updatedAt: ${record.updatedAt}`);
		if (record.lastError) console.log(`  error: ${record.lastError}`);
	}
	console.log("");
}
