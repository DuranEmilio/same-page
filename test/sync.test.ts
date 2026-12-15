// The sync of a tab against a server in this process, with the Store in memory.
import { SQL } from "bun";
import { afterAll, afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { type Options, Sync } from "../src/client/sync.ts";
import { start } from "../src/main.ts";
import type { Board } from "../src/mutators.ts";
import {
  DATABASE,
  database,
  MemoryStore,
  newId,
  sleep,
  testing,
  until,
} from "./helpers.ts";

const admin = new SQL(DATABASE, { max: 2 });
setDefaultTimeout(20_000);
const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const undo of cleanup.splice(0)) await undo();
});
afterAll(() => admin.close());

/** A server in this process, on a database of its own, and tabs on one board of it. */
async function setup() {
  const sql = new SQL(await database(admin, cleanup), { max: 10 });
  let app = await start({ sql, port: 0, mutators: testing });
  cleanup.unshift(async () => {
    await app.stop();
    await sql.close();
  });
  const board = newId("b_");
  return {
    sql,
    board,
    /** Stops the server and starts it again on the same port, as a deploy does. */
    async restart() {
      const port = app.server.port!; // a stopped server has none
      await app.stop();
      app = await start({ sql, port, mutators: testing });
    },
    /** A tab. The tabs of one browser share its store and its channel. */
    async tab(
      browser = { store: new MemoryStore(), channel: newId("browser_") },
      options: Partial<Options> = {},
    ) {
      const sync = await Sync.open({
        ...browser,
        board,
        server: app.server.url.origin,
        mutators: testing,
        ...options,
      });
      cleanup.unshift(() => sync.close());
      return sync;
    },
  };
}

/** A fetch that fails while `up` is false, as without a network. */
function network() {
  const state = {
    up: true,
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (!state.up) throw new TypeError("offline");
      return fetch(input, init);
    }) as typeof fetch,
  };
  return state;
}

const titles = (view: Board) => view.list("card").map(([, card]) => card.title);

test("1: an edit shows only once it is stored", async () => {
  const t = await setup();
  const store = new MemoryStore();
  const tab = await t.tab({ store, channel: newId("browser_") });
  const column = newId("col_");
  await tab.mutate("createColumn", { id: column, title: "To do", after: null });

  const add = store.add.bind(store);
  const held = Promise.withResolvers<void>();
  store.add = async (...args) => {
    await held.promise;
    return add(...args);
  };
  const shown: string[][] = [];
  tab.subscribe(() => shown.push(titles(tab.view)));
  const edit = tab.mutate("createCard", {
    id: newId("card_"),
    column,
    title: "Fix login",
    after: null,
  });
  await sleep(100);
  expect(titles(tab.view)).toEqual([]);
  expect(shown.flat()).not.toContain("Fix login");

  held.resolve();
  expect(await edit).toBeUndefined();
  expect(titles(tab.view)).toEqual(["Fix login"]);
});

test("an edit never leaves the screen between the push's answer and the pull that brings it", async () => {
  const t = await setup();
  const tab = await t.tab();
  const shown: string[][] = [];
  tab.subscribe(() => shown.push(titles(tab.view)));
  const column = newId("col_");
  await tab.mutate("createColumn", { id: column, title: "To do", after: null });
  await tab.mutate("createCard", {
    id: newId("card_"),
    column,
    title: "Fix login",
    after: null,
  });
  await until("the edits to end", () => tab.pending === 0);

  const first = shown.findIndex((view) => view.includes("Fix login"));
  expect(first).toBeGreaterThanOrEqual(0);
  for (const view of shown.slice(first)) expect(view).toEqual(["Fix login"]);
  const [row] = await t.sql`select data from rows where data->>'kind' = 'card'`;
  expect(row.data.title).toBe("Fix login");
});

test("an edit that the tab rejects is not stored", async () => {
  const t = await setup();
  const store = new MemoryStore();
  const tab = await t.tab({ store, channel: newId("browser_") });
  expect(
    await tab.mutate("editCard", { id: newId("card_"), title: "Fix login" }),
  ).toBe("the card was deleted");
  expect(tab.pending).toBe(0);
  expect((await store.load(t.board, "")).next).toBe(1);
});

test("7: a rejected edit leaves the screen of its author, who is told why, and no one else sees it", async () => {
  const t = await setup();
  const net = network();
  const told: [string, string][] = [];
  const author = await t.tab(undefined, {
    fetch: net.fetch,
    onRejected: (mutation, reason) => told.push([mutation.name, reason]),
  });
  const other = await t.tab();
  const seen: string[][] = [];
  other.subscribe(() => seen.push(titles(other.view)));

  const column = newId("col_");
  const card = newId("card_");
  await author.mutate("createColumn", {
    id: column,
    title: "To do",
    after: null,
  });
  await author.mutate("createCard", {
    id: card,
    column,
    title: "Fix login",
    after: null,
  });
  await until("the card to reach the other", () => other.view.get(card));

  net.up = false;
  expect(await other.mutate("deleteCard", { id: card })).toBeUndefined();
  await until("the deletion to end", () => other.pending === 0);
  expect(
    await author.mutate("editCard", { id: card, title: "Fix login on Safari" }),
  ).toBeUndefined();
  expect(titles(author.view)).toEqual(["Fix login on Safari"]);

  net.up = true;
  author.reconnect();
  await until("the rejection", () => told.length > 0);
  expect(told).toEqual([["editCard", "the card was deleted"]]);
  await until("the edit to leave", () => author.pending === 0);
  expect(titles(author.view)).toEqual([]);
  expect(seen.flat()).not.toContain("Fix login on Safari");
});

test("8: the tabs of one browser show each other's edits at once, also without a network", async () => {
  const t = await setup();
  const net = network();
  net.up = false;
  const browser = { store: new MemoryStore(), channel: newId("browser_") };
  const one = await t.tab(browser, { fetch: net.fetch });
  const two = await t.tab(browser, { fetch: net.fetch });

  const column = newId("col_");
  await one.mutate("createColumn", { id: column, title: "To do", after: null });
  await until("the column in the other tab", () => two.view.get(column));
  await two.mutate("renameColumn", { id: column, title: "Doing" });
  await until("the new title in the first tab", () =>
    one.view.list("column").some(([, data]) => data.title === "Doing"),
  );
  expect([one.pending, two.pending]).toEqual([2, 2]);
});

test("2: two tabs that push the same mutations at once apply them once", async () => {
  const t = await setup();
  const net = network();
  net.up = false;
  const browser = { store: new MemoryStore(), channel: newId("browser_") };
  const one = await t.tab(browser, { fetch: net.fetch });
  const two = await t.tab(browser, { fetch: net.fetch });
  const column = newId("col_");
  await one.mutate("createColumn", { id: column, title: "To do", after: null });
  for (let n = 1; n <= 5; n++) {
    await (n % 2 ? one : two).mutate("add", { counter: "counter_1", n });
  }

  net.up = true;
  one.reconnect();
  two.reconnect();
  await until("the edits to end", () => one.pending + two.pending === 0);
  const [counter] = await t.sql`select data from rows where id = 'counter_1'`;
  expect(counter.data.value).toBe(15);
  const [rejections] = await t.sql`select count(*)::int as n from rejections`;
  expect(rejections.n).toBe(0);
  expect(one.view.get("counter_1")).toEqual(counter.data);
  expect(two.view.get("counter_1")).toEqual(counter.data);
});

test("a pull keeps the pending edits on top of what it brings", async () => {
  const t = await setup();
  const author = await t.tab(undefined, {
    // Its pushes never leave, its pulls do
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith("/push")) throw new TypeError("offline");
      return fetch(input, init);
    }) as typeof fetch,
  });
  const other = await t.tab();
  const column = newId("col_");
  await other.mutate("createColumn", {
    id: column,
    title: "To do",
    after: null,
  });
  await until("the column to reach the author", () => author.view.get(column));

  await author.mutate("createCard", {
    id: newId("card_"),
    column,
    title: "mine",
    after: null,
  });
  await other.mutate("createCard", {
    id: newId("card_"),
    column,
    title: "theirs",
    after: null,
  });
  await until("their card to reach the author", () =>
    titles(author.view).includes("theirs"),
  );
  expect(titles(author.view).sort()).toEqual(["mine", "theirs"]);
  expect(author.pending).toBe(1);
});

test("5: after its server restarts, a tab hears of edits again before its next pull", async () => {
  const t = await setup();
  const watcher = await t.tab();
  const editor = await t.tab();
  await t.restart();
  const column = newId("col_");
  await editor.mutate("createColumn", {
    id: column,
    title: "To do",
    after: null,
  });
  // Well before the pull every 30 seconds
  await until(
    "the column in the other tab",
    () => watcher.view.get(column),
    10_000,
  );
});

test("4: a push that failed is sent again, with no one saying the network is back", async () => {
  const t = await setup();
  const net = network();
  const tab = await t.tab(undefined, { fetch: net.fetch });
  net.up = false;
  const column = newId("col_");
  await tab.mutate("createColumn", { id: column, title: "To do", after: null });
  await sleep(200); // its push fails meanwhile
  net.up = true;
  await until(
    "the column at the server",
    async () => (await t.sql`select 1 from rows where id = ${column}`).length,
  );
  await until("nothing pending", () => tab.pending === 0);
});
