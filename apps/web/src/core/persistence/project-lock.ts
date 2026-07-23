/** Thrown when a project was deleted and can no longer be mutated. */
export class ProjectDeletedError extends Error {
	readonly projectId: string;

	constructor(projectId: string) {
		super(`Project ${projectId} was deleted and can no longer be mutated`);
		this.name = "ProjectDeletedError";
		this.projectId = projectId;
	}
}

/**
 * Per-project exclusive queue + delete tombstones.
 * Serializes save/rename/delete so late autosaves cannot overwrite renames
 * or resurrect deleted projects.
 */
export class ProjectLock {
	private readonly tails = new Map<string, Promise<void>>();
	private readonly deleted = new Set<string>();

	isDeleted(projectId: string): boolean {
		return this.deleted.has(projectId);
	}

	markDeleted(projectId: string): void {
		this.deleted.add(projectId);
	}

	/**
	 * Run `fn` after all prior exclusive work for this project settles.
	 * Caller rejections do not break the queue for later work.
	 */
	async runExclusive<T>(projectId: string, fn: () => Promise<T>): Promise<T> {
		let settle!: () => void;
		const gate = new Promise<void>((resolve) => {
			settle = resolve;
		});

		const previous = this.tails.get(projectId) ?? Promise.resolve();
		this.tails.set(
			projectId,
			previous.then(
				() => gate,
				() => gate,
			),
		);

		try {
			await previous.catch(() => {});
			return await fn();
		} finally {
			settle();
		}
	}
}

export const projectLock = new ProjectLock();
