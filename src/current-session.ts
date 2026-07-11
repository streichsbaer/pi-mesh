export const CURRENT_MANAGED_SESSION_ENV = "PI_MESH_CURRENT_SESSION_ID";

export function getCurrentManagedSessionId(): string | undefined {
	return process.env[CURRENT_MANAGED_SESSION_ENV]?.trim() || undefined;
}

export async function withCurrentManagedSession<T>(meshId: string | undefined, callback: () => Promise<T>): Promise<T> {
	if (!meshId) return callback();
	const previous = process.env[CURRENT_MANAGED_SESSION_ENV];
	process.env[CURRENT_MANAGED_SESSION_ENV] = meshId;
	try {
		return await callback();
	} finally {
		if (previous === undefined) delete process.env[CURRENT_MANAGED_SESSION_ENV];
		else process.env[CURRENT_MANAGED_SESSION_ENV] = previous;
	}
}
