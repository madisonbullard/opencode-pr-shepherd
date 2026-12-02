declare global {
	var __prShepherdRequestLocks: Map<string, Promise<unknown>> | undefined;
}
// OpenCode reloads modules for each location, but all locations run in one server process.
// Keep one lock map there, including across reloads, so plugin instances take turns.
const locks = globalThis.__prShepherdRequestLocks ??= new Map<string, Promise<unknown>>();

export async function serial<T>(id: string, run: () => Promise<T>): Promise<T> {
	const previous = locks.get(id) ?? Promise.resolve();
	const next = previous.catch(() => {}).then(run);
	locks.set(id, next);
	try {
		return await next;
	} finally {
		if (locks.get(id) === next) locks.delete(id);
	}
}
