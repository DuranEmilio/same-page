// The Store on IndexedDB: one database, `same-page`, with the stores of SPEC.md section 7.
// IndexedDB runs the read-write transactions of a store one after another, also across tabs,
// so two tabs never take the same mutation id and no pull is applied over another.
import type { Args, Data } from "../mutators.ts";
import type { Pending, Store } from "./sync.ts";

type Record = {
  board: string;
  client: string;
  version: number;
  next: number;
  opened: number;
};

const opening = new Promise<IDBDatabase>((resolve, reject) => {
  const request = indexedDB.open("same-page", 1);
  request.onupgradeneeded = () => {
    const db = request.result;
    db.createObjectStore("boards", { keyPath: "board" });
    db.createObjectStore("rows", { keyPath: ["board", "id"] });
    db.createObjectStore("pending", { keyPath: ["board", "id"] });
  };
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => reject(request.error);
});

const result = <T>(request: IDBRequest<T>) =>
  new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });

type Stores = {
  boards: IDBObjectStore;
  rows: IDBObjectStore;
  pending: IDBObjectStore;
};

/** Runs `work` in one transaction and resolves once the transaction completes. */
async function transaction<T>(
  mode: IDBTransactionMode,
  work: (stores: Stores) => Promise<T>,
): Promise<T> {
  const tx = (await opening).transaction(["boards", "rows", "pending"], mode);
  const done = new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = tx.onerror = () =>
      reject(tx.error ?? new Error("the transaction was aborted"));
  });
  try {
    const value = await work({
      boards: tx.objectStore("boards"),
      rows: tx.objectStore("rows"),
      pending: tx.objectStore("pending"),
    });
    await done;
    return value;
  } catch (error) {
    try {
      tx.abort();
    } catch {}
    throw error;
  }
}

/** Every key of a board: ids are text in `rows` and numbers in `pending`, both below []. */
const all = (board: string) => IDBKeyRange.bound([board], [board, []]);

export const store: Store = {
  load: (board, client) =>
    transaction("readwrite", async ({ boards, rows, pending }) => {
      let record: Record | undefined = await result(boards.get(board));
      if (!record) {
        record = { board, client, version: 0, next: 1, opened: Date.now() };
        boards.put(record);
      }
      const [found, waiting] = await Promise.all([
        result<{ id: string; data: Data }[]>(rows.getAll(all(board))),
        result<(Pending & { board: string })[]>(pending.getAll(all(board))),
      ]);
      return {
        client: record.client,
        version: record.version,
        next: record.next,
        rows: new Map(found.map((row) => [row.id, row.data])),
        pending: waiting.map(({ id, name, args }) => ({ id, name, args })),
      };
    }),

  add: (board, name, args: Args) =>
    transaction("readwrite", async ({ boards, pending }) => {
      const record: Record = await result(boards.get(board));
      const mutation = { id: record.next, name, args };
      boards.put({ ...record, next: record.next + 1 });
      pending.put({ board, ...mutation });
      return mutation;
    }),

  apply: (board, base, pulled) =>
    transaction("readwrite", async ({ boards, rows, pending }) => {
      const record: Record = await result(boards.get(board));
      if (record.version !== base) return { applied: false, rejected: [] };
      if (pulled.reset) rows.delete(all(board));
      for (const { id, data } of pulled.rows) rows.put({ board, id, data });
      for (const id of pulled.deleted) rows.delete([board, id]);
      boards.put({ ...record, version: pulled.version });

      const ended = IDBKeyRange.bound(
        [board, 0],
        [board, pulled.lastMutationId],
      );
      const gone: Pending[] = await result(pending.getAll(ended));
      pending.delete(ended);
      const reasons = new Map(
        pulled.rejected.map(({ id, reason }) => [id, reason]),
      );
      return {
        applied: true,
        rejected: gone
          .filter((mutation) => reasons.has(mutation.id))
          .map(({ id, name, args }): [Pending, string] => [
            { id, name, args },
            reasons.get(id)!,
          ]),
      };
    }),
};

/** The boards opened on this device, the last one opened first, with the title the server had. */
export const opened = () =>
  transaction("readonly", async ({ boards, rows }) => {
    const records: Record[] = await result(boards.getAll());
    const titles = await Promise.all(
      records.map((record) => result(rows.get([record.board, "board"]))),
    );
    return records
      .map((record, i) => ({
        board: record.board,
        title: (titles[i]?.data.title as string | undefined) ?? "",
        opened: record.opened,
      }))
      .sort((a, b) => b.opened - a.opened);
  });
