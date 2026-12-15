// SPEC.md section 9: clients that edit one board at random while requests are lost, servers
// are killed and clients go offline or close their tabs. Its size comes from the environment:
//
//   CHAOS_CLIENTS=50 CHAOS_EDITS=100 bun test test/chaos.test.ts
import { SQL } from "bun";
import { afterAll, afterEach, expect, test } from "bun:test";
import { Sync } from "../src/client/sync.ts";
import type { Args, Board } from "../src/mutators.ts";
import {
  DATABASE,
  database,
  MemoryStore,
  newId,
  sleep,
  spawn,
  testing,
  until,
} from "./helpers.ts";

const CLIENTS = Number(process.env.CHAOS_CLIENTS ?? 20);
const EDITS = Number(process.env.CHAOS_EDITS ?? 40);

const admin = new SQL(DATABASE, { max: 2 });
const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const undo of cleanup.splice(0)) await undo();
});
afterAll(() => admin.close());

const pick = <T>(list: T[]) => list[Math.floor(Math.random() * list.length)];
const chance = (p: number) => Math.random() < p;

/** A random edit of what a tab shows. */
function edit(view: Board, counter: string): [string, Args] {
  const columns = view.list("column").map(([id]) => id);
  const cards = view.list("card").map(([id]) => id);
  const roll = Math.random();
  if (columns.length === 0 || roll < 0.05) {
    return [
      "createColumn",
      { id: newId("col_"), title: "Column", after: pick(columns) ?? null },
    ];
  }
  if (roll < 0.35)
    return ["add", { counter, n: 1 + Math.floor(Math.random() * 9) }];
  if (cards.length === 0 || roll < 0.6) {
    return [
      "createCard",
      {
        id: newId("card_"),
        column: pick(columns),
        title: "Card",
        after: pick(cards) ?? null,
      },
    ];
  }
  if (roll < 0.72)
    return ["editCard", { id: pick(cards), title: `Card ${roll}` }];
  if (roll < 0.86) {
    return [
      "moveCard",
      {
        id: pick(cards),
        column: pick(columns),
        after: chance(0.3) ? null : pick(cards),
      },
    ];
  }
  if (roll < 0.95) return ["deleteCard", { id: pick(cards) }];
  if (roll < 0.97) return ["deleteColumn", { id: pick(columns) }];
  return ["renameBoard", { title: `Board ${roll}` }];
}

test("2, 4 and 5: under failures, every mutation ends once and every screen shows the table", async () => {
  const url = await database(admin, cleanup);
  const script = `${import.meta.dir}/server-process.ts`;
  const servers = await Promise.all([
    spawn(script, url, cleanup),
    spawn(script, url, cleanup),
  ]);
  const board = newId("b_");
  let failing = true;
  const happened = { dropped: 0, lost: 0, kills: 0, offline: 0, restarts: 0 };

  // A balancer in front of the servers. Some requests never leave, some lose their answer
  const through = (client: { offline: boolean }) =>
    (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (client.offline || (failing && chance(0.05))) {
        happened.dropped++;
        throw new TypeError("the request did not leave");
      }
      const target = String(input).replace(
        "http://balancer",
        pick(servers)!.url,
      );
      const response = await fetch(target, init);
      if (init?.method === "POST" && failing && chance(0.05)) {
        await response.arrayBuffer();
        happened.lost++;
        throw new TypeError("the answer was lost");
      }
      return response;
    }) as typeof fetch;

  const killing = (async () => {
    while (failing) {
      await sleep(1000);
      const i = Math.floor(Math.random() * servers.length);
      servers[i]!.child.kill("SIGKILL");
      await servers[i]!.child.exited;
      happened.kills++;
      await sleep(200);
      servers[i] = await spawn(script, url, cleanup);
    }
  })();

  const clients = Array.from({ length: CLIENTS }, (_, n) => {
    const client = {
      store: new MemoryStore(),
      channel: newId("browser_"),
      counter: newId("counter_"),
      offline: false,
      tabs: [] as Sync[],
      stored: 0,
      added: 0,
      told: [] as number[],
      // Every fourth browser has two tabs on the board
      count: n % 4 === 0 ? 2 : 1,
      open: () =>
        Sync.open({
          store: client.store,
          channel: client.channel,
          board,
          server: "http://balancer",
          fetch: through(client),
          mutators: testing,
          onRejected: (mutation) => client.told.push(mutation.id),
        }),
    };
    return client;
  });
  cleanup.unshift(() => {
    for (const client of clients) for (const tab of client.tabs) tab.close();
  });

  await Promise.all(
    clients.map(async (client) => {
      for (let n = 0; n < client.count; n++)
        client.tabs.push(await client.open());
      for (let n = 0; n < EDITS; n++) {
        const tab = pick(client.tabs)!;
        const [name, args] = edit(tab.view, client.counter);
        if ((await tab.mutate(name, args)) === undefined) {
          client.stored++;
          if (name === "add") client.added += args.n as number;
        }
        await sleep(Math.random() * 300);
        if (chance(0.05)) {
          happened.offline++;
          client.offline = true;
          await sleep(300 + Math.random() * 1200);
          client.offline = false;
          for (const each of client.tabs) each.reconnect();
        }
        if (chance(0.05)) {
          // A closed tab keeps only what it stored
          happened.restarts++;
          const i = Math.floor(Math.random() * client.tabs.length);
          client.tabs[i]!.close();
          client.tabs[i] = await client.open();
        }
      }
    }),
  );

  failing = false;
  await killing;
  // Nobody says the network is back: the tabs' own retries, streams and pulls must end
  // every mutation, as after a server restarts
  const quiet = performance.now();

  const tabs = clients.flatMap((client) => client.tabs);
  const showsTable = (view: Board, rows: Map<string, unknown>) =>
    view.size === rows.size &&
    [...rows].every(([id, data]) => Bun.deepEquals(view.get(id), data));
  const sql = new SQL(url, { max: 2 });
  cleanup.unshift(() => sql.close());
  const rows = async () =>
    new Map<string, unknown>(
      (
        await sql`select id, data from rows where board = ${board} and data is not null`
      ).map((row: any) => [row.id, row.data]),
    );

  await until(
    "every mutation to end and every screen to show the table",
    async () => {
      if (tabs.some((tab) => tab.pending > 0)) return false;
      const current = await rows();
      return tabs.every((tab) => showsTable(tab.view, current));
    },
    60_000,
  );
  const settled = performance.now();

  const ended =
    await sql`select id, last_mutation_id from clients where board = ${board}`;
  const rejections = await sql`
      select client, mutation_id from rejections where board = ${board} order by mutation_id`;
  const current = await rows();
  for (const client of clients) {
    const { client: id } = await client.store.load(board, "");
    const last = ended.find((row: any) => row.id === id);
    // Every mutation it stored ended: applied once, or rejected once and told once
    expect(Number(last?.last_mutation_id ?? 0)).toBe(client.stored);
    expect(client.told).toEqual(
      rejections
        .filter((row: any) => row.client === id)
        .map((row: any) => Number(row.mutation_id)),
    );
    // An addition applied twice, or lost, would show in the sum
    expect(
      (current.get(client.counter) as { value: number } | undefined)?.value ??
        0,
    ).toBe(client.added);
  }
  console.log(
    `chaos: ${CLIENTS} clients, ${clients.reduce((sum, c) => sum + c.stored, 0)} mutations stored, ` +
      `${rejections.length} rejected, ${current.size} rows; ` +
      `${happened.dropped} requests dropped, ${happened.lost} answers lost, ` +
      `${happened.kills} servers killed, ${happened.offline} times offline, ${happened.restarts} tabs reopened; ` +
      `quiet after ${((settled - quiet) / 1000).toFixed(1)} s`,
  );
  expect(happened.kills).toBeGreaterThan(0);
}, 120_000);
