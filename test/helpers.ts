// What the test files share: waiting, databases, server processes, the Store in memory and
// the mutation that only the tests have.
import type { SQL } from "bun";
import type { Copy, Pending, Pulled, Store } from "../src/client/sync.ts";
import {
  type Args,
  type Data,
  type Mutators,
  mutators,
  Rejected,
} from "../src/mutators.ts";

export const sleep = (ms: number) =>
  new Promise((resolve) => setTimeout(resolve, ms));

/** Resolves with the first truthy value that `check` gives. */
export async function until<T>(
  what: string,
  check: () => T | Promise<T>,
  ms = 5000,
): Promise<Exclude<T, false | null | undefined | 0 | "">> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value as Exclude<T, false | null | undefined | 0 | "">;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(15);
  }
}

export const newId = (prefix: string) =>
  prefix + crypto.randomUUID().replaceAll("-", "");

export const DATABASE =
  process.env.DATABASE_URL ?? "postgres://postgres@127.0.0.1:54331/postgres";

let databases = 0;
/** A database of its own for one test, dropped by `cleanup`. */
export async function database(admin: SQL, cleanup: (() => unknown)[]) {
  const name = `test_${process.pid}_${++databases}`;
  await admin.unsafe(`create database ${name}`);
  cleanup.push(() => admin.unsafe(`drop database ${name} with (force)`));
  const url = new URL(DATABASE);
  url.pathname = `/${name}`;
  return url.href;
}

/** A server started by `script` in a process of its own, killed by `cleanup`. */
export async function spawn(
  script: string,
  url: string,
  cleanup: (() => unknown)[],
) {
  const child = Bun.spawn(["bun", script], {
    env: { ...process.env, DATABASE_URL: url, PORT: "0" },
    stdout: "pipe",
    stderr: "inherit",
  });
  cleanup.unshift(async () => {
    child.kill("SIGKILL");
    await child.exited;
  });
  let out = "";
  for await (const chunk of child.stdout) {
    out += new TextDecoder().decode(chunk);
    const listening = out.match(/listening on (\S+?)\/?\s/);
    if (listening) return { url: listening[1]!, child };
  }
  throw new Error("the server stopped before it listened");
}

type Counter = { kind: "counter"; value: number };

/**
 * The app's mutations, and one that adds `n` to a counter: a mutation applied twice, or
 * lost, shows in its sum.
 */
export const testing: Mutators = {
  ...mutators,
  add(board, { counter, n }) {
    if (
      typeof counter !== "string" ||
      !counter.startsWith("counter_") ||
      !Number.isSafeInteger(n)
    ) {
      throw new Rejected("the arguments are not valid");
    }
    const row = board.get(counter) as unknown as Counter | undefined;
    const value = (row?.value ?? 0) + (n as number);
    board.put(counter, { kind: "counter", value } as unknown as Data);
  },
};

/** The Store of one browser, in memory: what is left of it when its tabs close. */
export class MemoryStore implements Store {
  #boards = new Map<string, Copy>();

  async load(board: string, client: string) {
    if (!this.#boards.has(board)) {
      this.#boards.set(board, {
        client,
        version: 0,
        next: 1,
        rows: new Map(),
        pending: [],
      });
    }
    return structuredClone(this.#boards.get(board)!);
  }

  async add(board: string, name: string, args: Args) {
    const copy = this.#boards.get(board)!;
    const mutation = { id: copy.next++, name, args: structuredClone(args) };
    copy.pending.push(mutation);
    return structuredClone(mutation);
  }

  async apply(board: string, base: number, pulled: Pulled) {
    const copy = this.#boards.get(board)!;
    if (copy.version !== base) return { applied: false, rejected: [] };
    if (pulled.reset) copy.rows.clear();
    for (const { id, data } of pulled.rows) copy.rows.set(id, data);
    for (const id of pulled.deleted) copy.rows.delete(id);
    copy.version = pulled.version;
    const reasons = new Map(
      pulled.rejected.map(({ id, reason }) => [id, reason]),
    );
    const rejected: [Pending, string][] = [];
    for (const mutation of copy.pending) {
      const reason = reasons.get(mutation.id);
      if (mutation.id <= pulled.lastMutationId && reason)
        rejected.push([mutation, reason]);
    }
    copy.pending = copy.pending.filter(
      (mutation) => mutation.id > pulled.lastMutationId,
    );
    return { applied: true, rejected };
  }
}
