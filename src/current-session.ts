export const CURRENT_MANAGED_SESSION_ENV = "PI_MESH_CURRENT_SESSION_ID";

export function getCurrentManagedSessionId(): string | undefined {
	return process.env[CURRENT_MANAGED_SESSION_ENV]?.trim() || undefined;
}

export function setCurrentManagedSessionId(meshId: string | undefined): void {
	if (meshId === undefined) delete process.env[CURRENT_MANAGED_SESSION_ENV];
	else process.env[CURRENT_MANAGED_SESSION_ENV] = meshId;
}

export async function withCurrentManagedSession<T>(meshId: string | undefined, callback: () => Promise<T>): Promise<T> {
	const previous = process.env[CURRENT_MANAGED_SESSION_ENV];
	setCurrentManagedSessionId(meshId);
	try {
		return await callback();
	} finally {
		if (previous === undefined) delete process.env[CURRENT_MANAGED_SESSION_ENV];
		else process.env[CURRENT_MANAGED_SESSION_ENV] = previous;
	}
}
