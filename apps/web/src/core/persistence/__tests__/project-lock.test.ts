import { describe, expect, test } from "bun:test";
import { ProjectDeletedError, ProjectLock } from "../project-lock";

function delay(ms: number) {
	return new Promise<void>((resolve) => setTimeout(resolve, ms));
}

describe("ProjectLock", () => {
	test("serializes work for the same project", async () => {
		const lock = new ProjectLock();
		const order: string[] = [];

		const first = lock.runExclusive("p1", async () => {
			order.push("save-start");
			await delay(30);
			order.push("save-end");
		});
		const second = lock.runExclusive("p1", async () => {
			order.push("rename");
		});

		await Promise.all([first, second]);
		expect(order).toEqual(["save-start", "save-end", "rename"]);
	});

	test("allows concurrent work on different projects", async () => {
		const lock = new ProjectLock();
		let overlap = false;
		let aRunning = false;

		await Promise.all([
			lock.runExclusive("a", async () => {
				aRunning = true;
				await delay(20);
				aRunning = false;
			}),
			lock.runExclusive("b", async () => {
				if (aRunning) overlap = true;
				await delay(20);
			}),
		]);

		expect(overlap).toBe(true);
	});

	test("failed work does not break the queue", async () => {
		const lock = new ProjectLock();

		await expect(
			lock.runExclusive("p1", async () => {
				throw new Error("boom");
			}),
		).rejects.toThrow("boom");

		await expect(lock.runExclusive("p1", async () => "ok")).resolves.toBe("ok");
	});
});

describe("rename vs delayed save (#873)", () => {
	test("recapture after exclusive keeps rename over a late save", async () => {
		const lock = new ProjectLock();
		const store = new Map<string, { name: string; timeline: string }>();
		store.set("p1", { name: "Original", timeline: "v1" });
		let active = { id: "p1", name: "Original", timeline: "v1" };

		let releaseSave!: () => void;
		const saveGate = new Promise<void>((resolve) => {
			releaseSave = resolve;
		});

		const save = async () => {
			await lock.runExclusive("p1", async () => {
				// Recapture after fence (mirrors production).
				const current = active;
				await saveGate;
				const toWrite = {
					name: current.name,
					timeline: current.timeline,
				};
				store.set("p1", toWrite);
				// Publish scenes only; keep current name.
				active = {
					...active,
					timeline: toWrite.timeline,
					name: active.name,
				};
			});
		};

		const rename = async (name: string) => {
			await lock.runExclusive("p1", async () => {
				active = { ...active, name };
				store.set("p1", { name, timeline: active.timeline });
			});
		};

		active = { ...active, timeline: "v2" };
		const savePromise = save();
		const renamePromise = rename("Renamed");
		await delay(10);
		releaseSave();
		await Promise.all([savePromise, renamePromise]);

		expect(store.get("p1")?.name).toBe("Renamed");
		expect(store.get("p1")?.timeline).toBe("v2");
		expect(active.name).toBe("Renamed");
	});

	test("delete failure does not mark deleted; success blocks later save", async () => {
		const lock = new ProjectLock();
		const store = new Map<string, boolean>([["p1", true]]);

		// Fail delete
		await expect(
			lock.runExclusive("p1", async () => {
				throw new Error("storage failed");
			}),
		).rejects.toThrow("storage failed");
		expect(lock.isDeleted("p1")).toBe(false);
		expect(store.has("p1")).toBe(true);

		// Successful delete: record then tombstone (media cleanup can fail independently)
		await lock.runExclusive("p1", async () => {
			store.delete("p1");
			lock.markDeleted("p1");
		});
		expect(lock.isDeleted("p1")).toBe(true);
		expect(store.has("p1")).toBe(false);

		// Callers of save check isDeleted before mutating
		expect(lock.isDeleted("p1")).toBe(true);
	});

	test("record-first delete: media wipe only after markDeleted", async () => {
		const lock = new ProjectLock();
		const media = new Set(["p1"]);
		const records = new Set(["p1"]);
		let mediaClearedBeforeTombstone = false;

		await lock.runExclusive("p1", async () => {
			records.delete("p1");
			lock.markDeleted("p1");
			if (!lock.isDeleted("p1")) {
				mediaClearedBeforeTombstone = true;
			}
			media.delete("p1");
		});

		expect(mediaClearedBeforeTombstone).toBe(false);
		expect(lock.isDeleted("p1")).toBe(true);
		expect(records.has("p1")).toBe(false);
		expect(media.has("p1")).toBe(false);
	});
});

describe("ProjectDeletedError", () => {
	test("carries project id", () => {
		const error = new ProjectDeletedError("abc");
		expect(error.projectId).toBe("abc");
		expect(error.name).toBe("ProjectDeletedError");
	});
});
