// One tab on one board: its edits, their trip to the server, and what it shows. It runs in
// the browser and, with a Store in memory, in the tests.
import {
  type Args,
  Board,
  type Data,
  type Mutators,
  mutators as app,
  run,
} from "../mutators.ts";

export type Pending = { id: number; name: string; args: Args };

/** A board as a browser keeps it: the server's copy and the edits not ended yet. */
export type Copy = {
  client: string;
  /** The version of `rows`. */
  version: number;
  /** The id the next mutation takes. */
  next: number;
  rows: Map<string, Data>;
  /** In the order of their ids. */
  pending: Pending[];
};

/** The answer of a pull, as SPEC.md section 6 says. */
export type Pulled = {
  version: number;
  lastMutationId: number;
  rows: { id: string; data: Data }[];
  deleted: string[];
  rejected: { id: number; reason: string }[];
  reset: boolean;
};

/** Where a browser keeps its boards. Every method is one transaction. */
export interface Store {
  /** The copy of a board, made empty with this client id when there is none. */
  load(board: string, client: string): Promise<Copy>;
  /** Stores a mutation with the board's next id. */
  add(board: string, name: string, args: Args): Promise<Pending>;
  /**
   * Applies a pull made from version `base`, unless the copy moved since then. Drops the
   * pending mutations the pull ended, and returns the rejected ones among them.
   */
  apply(
    board: string,
    base: number,
    pulled: Pulled,
  ): Promise<{ applied: boolean; rejected: [Pending, string][] }>;
}

export type Options = {
  store: Store;
  board: string;
  /** Where the API is: nothing in the browser, where it is the page's own origin. */
  server?: string;
  fetch?: typeof fetch;
  mutators?: Mutators;
  /** The BroadcastChannel of the tabs of one browser. */
  channel?: string;
  /** A mutation of this tab's client that the server rejected. */
  onRejected?: (mutation: Pending, reason: string) => void;
};

const BATCH = 100; // mutations in one push, the most the server takes
const EVERY = 30_000; // milliseconds between pulls, in case the event stream was cut
const LONGEST = 30_000; // milliseconds between retries after network failures, at most

const backoff = (failures: number) => Math.min(LONGEST, 1000 * 2 ** failures);

export class Sync {
  /** What the tab shows: the server's copy with the pending mutations run on top. */
  view = new Board();
  /** Whether the last request reached the server. */
  online = true;
  /** Whether a push is on its way. */
  pushing = false;

  #options: Required<Omit<Options, "onRejected">> & Pick<Options, "onRejected">;
  #client = `c_${crypto.randomUUID().replaceAll("-", "")}`;
  #version = 0;
  #next = 1;
  #rows = new Map<string, Data>();
  #pending: Pending[] = [];
  #listeners = new Set<() => void>();
  #closed = false;
  // Store work of this tab runs one task at a time, so no two loads finish out of order
  #queue: Promise<unknown> = Promise.resolve();
  #channel: BroadcastChannel;
  #stream = new AbortController();
  #timers: Record<
    "retry" | "every" | "wait",
    ReturnType<typeof setTimeout> | undefined
  > = {
    retry: undefined,
    every: undefined,
    wait: undefined,
  };
  #wake = () => {};
  #pushFailures = 0;
  #again = { push: false, pull: false };
  #running: { push?: Promise<void>; pull?: Promise<void> } = {};

  /** Opens a board from the store, then syncs it while the network lets it. */
  static async open(options: Options) {
    const sync = new Sync(options);
    await sync.#serial(() => sync.#load());
    sync.#start();
    return sync;
  }

  private constructor(options: Options) {
    this.#options = {
      server: "",
      fetch: globalThis.fetch,
      mutators: app,
      channel: "same-page",
      ...options,
    };
    this.#channel = new BroadcastChannel(this.#options.channel);
    this.#channel.onmessage = (event) => {
      if (event.data === this.#options.board) this.#serial(() => this.#load());
    };
  }

  get pending() {
    return this.#pending.length;
  }

  subscribe(listener: () => void) {
    this.#listeners.add(listener);
    return () => void this.#listeners.delete(listener);
  }

  /**
   * Makes an edit. Resolves with why it was rejected, or with nothing once it is stored and
   * shown, never before.
   */
  mutate(name: string, args: Args): Promise<string | undefined> {
    return this.#serial(async () => {
      if (this.#closed) return "the board is closed";
      const trial = new Board(this.#rows);
      trial.changes = new Map(this.view.changes);
      const reason = run(trial, this.#options.mutators, name, args);
      if (reason) return reason;
      await this.#options.store.add(this.#options.board, name, args);
      await this.#load();
      this.#channel.postMessage(this.#options.board);
      void this.push();
    });
  }

  /** Sends the pending mutations. One push at a time: a call during one makes another after. */
  push() {
    return this.#once("push", () => this.#pushOnce());
  }

  /** Brings what changed on the server. One pull at a time, like push. */
  pull() {
    return this.#once("pull", () => this.#pullOnce());
  }

  /** The browser says it is online: try everything again at once. */
  reconnect() {
    this.#pushFailures = 0;
    clearTimeout(this.#timers.retry);
    this.#wake();
    void this.push();
    void this.pull();
  }

  close() {
    this.#closed = true;
    this.#stream.abort();
    this.#wake();
    clearTimeout(this.#timers.retry);
    clearTimeout(this.#timers.wait);
    clearInterval(this.#timers.every);
    this.#channel.close();
  }

  #start() {
    void this.#listen();
    this.#timers.every = setInterval(() => void this.pull(), EVERY);
    void this.pull();
    void this.push();
  }

  #serial<T>(task: () => Promise<T>): Promise<T> {
    const result = this.#queue.then(task);
    this.#queue = result.catch(() => {});
    return result;
  }

  // ponytail: reads the whole copy after every edit and every pull, which keeps the tabs of
  // one browser right with no more code. If it shows with 2,000 rows, keep the copy in
  // memory and read only what changed.
  async #load() {
    const copy = await this.#options.store.load(
      this.#options.board,
      this.#client,
    );
    this.#client = copy.client;
    this.#version = copy.version;
    this.#next = copy.next;
    this.#rows = copy.rows;
    this.#pending = copy.pending;
    this.#render();
  }

  #render() {
    const view = new Board(this.#rows);
    // A pending mutation that no longer applies is left out until the server rejects it
    for (const { name, args } of this.#pending)
      run(view, this.#options.mutators, name, args);
    this.view = view;
    this.#changed();
  }

  #changed() {
    for (const listener of this.#listeners) listener();
  }

  #once(what: "push" | "pull", work: () => Promise<void>) {
    this.#again[what] = true;
    this.#running[what] ??= (async () => {
      try {
        while (this.#again[what] && !this.#closed) {
          this.#again[what] = false;
          await work().catch(console.error);
        }
      } finally {
        // In the same step that ends the loop: a call a moment later starts a new one,
        // instead of finding this one about to end and leaving its work undone
        this.#running[what] = undefined;
      }
    })();
    return this.#running[what];
  }

  async #request(path: string, body: unknown) {
    // Called on its own: a browser's fetch called as a method of another object throws
    const { server, board, fetch } = this.#options;
    try {
      const response = await fetch(`${server}/api/boards/${board}/${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(10_000),
      });
      const json =
        response.ok || response.status === 409 ? await response.json() : null;
      this.#online(true);
      return { status: response.status, json };
    } catch {
      this.#online(false);
      return { status: 0, json: null };
    }
  }

  #online(online: boolean) {
    if (this.online === online) return;
    this.online = online;
    this.#changed();
  }

  async #pushOnce() {
    // A Web Lock keeps two tabs from sending the same mutations at the same moment. Promise 2
    // does not depend on it, and Bun has none
    const locks = globalThis.navigator?.locks;
    if (!locks) return this.#pushLocked();
    await locks.request(`same-page ${this.#options.board}`, () =>
      this.#pushLocked(),
    );
  }

  async #pushLocked() {
    // The tab that held the lock may have ended what this one still has
    await this.#serial(() => this.#load());
    const batch = this.#pending.slice(0, BATCH);
    if (batch.length === 0) return;
    this.pushing = true;
    this.#changed();
    const { status } = await this.#request("push", {
      client: this.#client,
      mutations: batch,
    });
    this.pushing = false;
    this.#changed();
    if (status === 200) {
      this.#pushFailures = 0;
      // The answer changes nothing on the screen: the pull that brings the effect drops
      // the mutations, so the screen never shows a state between the two
      await this.pull();
      if (this.#pending.some((mutation) => mutation.id > batch.at(-1)!.id)) {
        this.#again.push = true;
      }
      return;
    }
    // 409 means the server ended mutations this tab still has: a pull drops them. Anything
    // else is a failure of the network or of the server
    if (status === 409) await this.pull();
    clearTimeout(this.#timers.retry);
    this.#timers.retry = setTimeout(
      () => void this.push(),
      backoff(this.#pushFailures++),
    );
  }

  async #pullOnce() {
    const base = this.#version;
    const lastMutationId = (this.#pending[0]?.id ?? this.#next) - 1;
    const { status, json } = await this.#request("pull", {
      client: this.#client,
      version: base,
      lastMutationId,
    });
    if (status !== 200 || this.#closed) return;
    await this.#serial(async () => {
      const { board, store } = this.#options;
      const { applied, rejected } = await store.apply(
        board,
        base,
        json as Pulled,
      );
      for (const [mutation, reason] of rejected)
        this.#options.onRejected?.(mutation, reason);
      await this.#load();
      // Another tab moved the copy meanwhile: pull again from where it is now
      if (!applied) this.#again.pull = true;
      else this.#channel.postMessage(board);
    });
  }

  /** Reads the board's event stream, and opens it again whenever it ends. */
  async #listen() {
    const { server, board, fetch } = this.#options;
    for (let failures = 0; !this.#closed; failures++) {
      try {
        const response = await fetch(`${server}/api/boards/${board}/events`, {
          signal: this.#stream.signal,
        });
        this.#online(true);
        if (!response.ok || !response.body)
          throw new Error(`events: ${response.status}`);
        failures = 0;
        const reader = response.body
          .pipeThrough(new TextDecoderStream())
          .getReader();
        let buffer = "";
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += value;
          const events = buffer.split("\n\n");
          buffer = events.pop()!;
          for (const event of events) {
            const data = event.match(/^data: (\d+)$/m);
            if (data && Number(data[1]) !== this.#version) void this.pull();
          }
        }
      } catch {
        if (!this.#closed) this.#online(false);
      }
      if (this.#closed) return;
      await new Promise<void>((resolve) => {
        this.#timers.wait = setTimeout(resolve, backoff(failures));
        this.#wake = resolve;
      });
    }
  }
}
