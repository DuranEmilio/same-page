// The protocol of SPEC.md section 6, through HTTP, against a real PostgreSQL (`bun run db`).
import { SQL } from "bun";
import {
  afterAll,
  afterEach,
  expect,
  setDefaultTimeout,
  spyOn,
  test,
} from "bun:test";
import { start } from "../src/main.ts";
import { forget } from "../src/server.ts";
import { until } from "./helpers.ts";

const base =
  process.env.DATABASE_URL ?? "postgres://postgres@127.0.0.1:54331/postgres";
const admin = new SQL(base, { max: 2 });
setDefaultTimeout(20_000);

const newId = (prefix: string) =>
  prefix + crypto.randomUUID().replaceAll("-", "");
type Mutation = [name: string, args: Record<string, unknown>];

// Every test gets a database of its own
let databases = 0;
const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const undo of cleanup.splice(0)) await undo();
});
afterAll(() => admin.close());

async function database() {
  const name = `test_${process.pid}_${++databases}`;
  await admin.unsafe(`create database ${name}`);
  cleanup.push(() => admin.unsafe(`drop database ${name} with (force)`));
  const url = new URL(base);
  url.pathname = `/${name}`;
  return url.href;
}

async function call(
  url: string,
  body?: unknown,
  method = body ? "POST" : "GET",
) {
  const response = await fetch(url, {
    method,
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
  const text = await response.text();
  return { status: response.status, json: text ? JSON.parse(text) : null };
}

/** A server in this process, on a database of its own. */
async function setup() {
  const url = await database();
  const sql = new SQL(url, { max: 10 });
  const app = await start({ sql, port: 0 });
  cleanup.unshift(async () => {
    await app.stop();
    await sql.close();
  });
  return { sql, url, at: app.server.url.href, ...on(app.server.url.href) };
}

/** Clients of the server at `at`. */
function on(at: string) {
  return {
    client(board: string, id = newId("c_")) {
      let next = 1;
      const path = `${at}api/boards/${board}`;
      return {
        id,
        /** These mutations, numbered as the next ones of this client. */
        next: (...list: Mutation[]) =>
          list.map(([name, args]) => ({ id: next++, name, args })),
        push: (mutations: unknown[]) =>
          call(`${path}/push`, { client: id, mutations }),
        pull: (version = 0, lastMutationId = 0) =>
          call(`${path}/pull`, { client: id, version, lastMutationId }),
      };
    },
  };
}

const count = async (sql: SQL, from: string) =>
  (await sql.unsafe(`select count(*)::int as n from ${from}`))[0].n as number;

/** The versions that arrive on a board's event stream. */
async function listen(at: string, board: string) {
  const abort = new AbortController();
  cleanup.unshift(() => abort.abort());
  const response = await fetch(`${at}api/boards/${board}/events`, {
    signal: abort.signal,
  });
  expect(response.headers.get("content-type")).toBe("text/event-stream");
  const versions: number[] = [];
  (async () => {
    let buffer = "";
    for await (const chunk of response.body!) {
      buffer += new TextDecoder().decode(chunk);
      const events = buffer.split("\n\n");
      buffer = events.pop()!;
      for (const event of events) {
        const data = event.match(/^data: (\d+)$/m);
        if (data) versions.push(Number(data[1]));
      }
    }
  })().catch(() => {});
  return versions;
}

/** `bun src/main.ts` in a process of its own, to be killed. */
async function spawn(url: string) {
  const child = Bun.spawn(["bun", `${import.meta.dir}/../src/main.ts`], {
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
    const listening = out.match(/listening on (\S+)/);
    if (listening) return listening[1]!;
  }
  throw new Error("the server stopped before it listened");
}

test("2: a push sent twice is applied once", async () => {
  const t = await setup();
  const board = newId("b_");
  const me = t.client(board);
  const mutations = me.next(
    ["createColumn", { id: newId("col_"), title: "To do", after: null }],
    ["renameBoard", { title: "Launch" }],
  );
  expect(await me.push(mutations)).toEqual({
    status: 200,
    json: { lastMutationId: 2 },
  });
  expect(await me.push(mutations)).toEqual({
    status: 200,
    json: { lastMutationId: 2 },
  });
  expect(await me.push(mutations.slice(1))).toEqual({
    status: 200,
    json: { lastMutationId: 2 },
  });
  expect((await me.pull()).json).toMatchObject({
    version: 1,
    lastMutationId: 2,
  });
  expect(await count(t.sql, "rejections")).toBe(0);
});

test("2: a push sent from many connections at once is applied once", async () => {
  const t = await setup();
  const board = newId("b_");
  const me = t.client(board);
  const column = newId("col_");
  const first = me.next([
    "createColumn",
    { id: column, title: "To do", after: null },
  ]);
  const answers = await Promise.all(
    Array.from({ length: 20 }, () => me.push(first)),
  );
  for (const answer of answers)
    expect(answer.json).toEqual({ lastMutationId: 1 });

  // Two tabs send what they have at the same moment, one more than the other
  const cards = me.next(
    ...[1, 2, 3].map((n): Mutation => [
      "createCard",
      { id: newId("card_"), column, title: `${n}`, after: null },
    ]),
  );
  const both = await Promise.all([me.push(cards.slice(0, 2)), me.push(cards)]);
  expect(both.map((answer) => answer.status)).toEqual([200, 200]);
  expect(await count(t.sql, "rows where data->>'kind' = 'card'")).toBe(3);
  expect(await count(t.sql, "rejections")).toBe(0);
  expect((await me.pull()).json.lastMutationId).toBe(4);
});

test("2: a push that fails in the database leaves nothing, and is applied when sent again", async () => {
  const t = await setup();
  const error = spyOn(console, "error").mockImplementation(() => {});
  await t.sql.unsafe(`
    create function refuse() returns trigger language plpgsql as $$
      begin raise exception 'no clients today'; end $$;
    create trigger refuse before insert on clients for each row execute function refuse()`);
  const board = newId("b_");
  const me = t.client(board);
  const mutations = me.next(["renameBoard", { title: "Launch" }]);
  expect((await me.push(mutations)).status).toBe(500);
  expect(error).toHaveBeenCalledTimes(1);
  error.mockRestore();
  expect(await count(t.sql, "boards")).toBe(0);
  expect(await count(t.sql, "rows")).toBe(0);

  await t.sql.unsafe(`drop trigger refuse on clients`);
  expect((await me.push(mutations)).json).toEqual({ lastMutationId: 1 });
  expect((await me.pull()).json.rows).toEqual([
    { id: "board", data: { kind: "board", title: "Launch" } },
  ]);
});

test("3: a push with a gap gets 409 and changes nothing", async () => {
  const t = await setup();
  const board = newId("b_");
  const me = t.client(board);
  const [first, , third] = me.next(
    ["renameBoard", { title: "One" }],
    ["renameBoard", { title: "Two" }],
    ["renameBoard", { title: "Three" }],
  );
  expect(await me.push([third])).toEqual({
    status: 409,
    json: { error: "a mutation is missing before this push", expected: 1 },
  });
  expect(await count(t.sql, "boards")).toBe(0);
  await me.push([first]);
  expect((await me.push([third])).json.expected).toBe(2);
  expect((await me.pull()).json).toMatchObject({
    version: 1,
    lastMutationId: 1,
    rows: [{ id: "board", data: { kind: "board", title: "One" } }],
  });
});

test("3: a rejected mutation in the middle of a push leaves the ones after it", async () => {
  const t = await setup();
  const board = newId("b_");
  const me = t.client(board);
  const column = newId("col_");
  const [kept, lost] = [newId("card_"), newId("card_")];
  const answer = await me.push(
    me.next(
      ["createColumn", { id: column, title: "To do", after: null }],
      [
        "createCard",
        { id: lost, column: newId("col_"), title: "lost", after: null },
      ],
      ["createCard", { id: kept, column, title: "kept", after: null }],
    ),
  );
  expect(answer.json).toEqual({ lastMutationId: 3 });
  const { json } = await me.pull();
  expect(json.rows.map((row: { id: string }) => row.id).sort()).toEqual(
    [column, kept].sort(),
  );
  expect(json.rejected).toEqual([{ id: 2, reason: "the column was deleted" }]);
});

test("5: a pull misses nothing", async () => {
  const t = await setup();
  const board = newId("b_");
  const reader = t.client(board);
  const copy = new Map<string, unknown>();
  let version = 0;
  const pull = async () => {
    const { json } = await reader.pull(version);
    if (json.reset) copy.clear();
    for (const row of json.rows) copy.set(row.id, row.data);
    for (const id of json.deleted) copy.delete(id);
    version = json.version;
  };
  let writing = true;
  const pulling = (async () => {
    while (writing) await pull();
  })();

  // Writers that edit one board at once, each in a column of its own
  await Promise.all(
    Array.from({ length: 8 }, async () => {
      const writer = t.client(board);
      const column = newId("col_");
      await writer.push(
        writer.next(["createColumn", { id: column, title: "c", after: null }]),
      );
      const cards: string[] = [];
      for (let n = 0; n < 25; n++) {
        const card = newId("card_");
        cards.push(card);
        const mutations: Mutation[] = [
          ["createCard", { id: card, column, title: `${n}`, after: null }],
        ];
        if (n % 3 === 2) mutations.push(["deleteCard", { id: cards.shift() }]);
        if (n % 2 === 1)
          mutations.push(["editCard", { id: cards[0], description: `${n}` }]);
        expect((await writer.push(writer.next(...mutations))).status).toBe(200);
      }
    }),
  );
  writing = false;
  await pulling;
  await pull();

  const table =
    await t.sql`select id, data from rows where board = ${board} and data is not null`;
  const sorted = (entries: Iterable<[string, unknown]>) =>
    [...entries].sort(([a], [b]) => (a < b ? -1 : 1));
  expect(sorted(copy)).toEqual(
    sorted(table.map((row: any) => [row.id, row.data])),
  );
  expect(copy.size).toBe(8 * (1 + 25 - 8));
});

test("5: a push reaches the event streams on every process", async () => {
  const url = await database();
  const [one, two] = await Promise.all([spawn(url), spawn(url)]);
  const board = newId("b_");
  const versions = await listen(two, board);
  await until(
    "the version of a board that does not exist",
    () => versions.length === 1,
  );
  expect(versions).toEqual([0]);

  const me = on(one).client(board);
  await me.push(me.next(["renameBoard", { title: "Launch" }]));
  await me.push(me.next(["renameBoard", { title: "Launched" }]));
  await until("the two versions", () => versions.length === 3);
  expect(versions).toEqual([0, 1, 2]);
});

test("7: a rejection reaches the pull of its client and of no one else", async () => {
  const t = await setup();
  const board = newId("b_");
  const [author, other] = [t.client(board), t.client(board)];
  const column = newId("col_");
  const card = newId("card_");
  await author.push(
    author.next(
      ["createColumn", { id: column, title: "To do", after: null }],
      ["createCard", { id: card, column, title: "Fix login", after: null }],
    ),
  );
  await other.push(other.next(["deleteCard", { id: card }]));
  await author.push(
    author.next(
      ["editCard", { id: card, title: "Fix login on Safari" }],
      ["renameBoard", { title: "" }],
    ),
  );

  expect((await author.pull()).json.rejected).toEqual([
    { id: 3, reason: "the card was deleted" },
    { id: 4, reason: "the title is not valid" },
  ]);
  expect((await author.pull(0, 3)).json.rejected).toEqual([
    { id: 4, reason: "the title is not valid" },
  ]);
  expect((await author.pull(0, 4)).json.rejected).toEqual([]);
  expect((await other.pull()).json.rejected).toEqual([]);
  expect(
    (await other.pull()).json.rows.map((row: { id: string }) => row.id),
  ).toEqual([column]);
});

test("9: no route lists boards, and a board that does not exist pulls as an empty one", async () => {
  const t = await setup();
  await t
    .client(newId("b_"))
    .push([{ id: 1, name: "renameBoard", args: { title: "Secret" } }]);
  for (const path of [
    "api/boards",
    "api/boards/",
    "api",
    "api/boards/all/pull",
  ]) {
    expect((await call(t.at + path)).status).toBe(404);
  }
  const board = newId("b_");
  expect((await t.client(board).pull()).json).toEqual({
    version: 0,
    lastMutationId: 0,
    rows: [],
    deleted: [],
    rejected: [],
    reset: false,
  });
  expect(await count(t.sql, "boards")).toBe(1);
  const versions = await listen(t.at, board);
  await until("a version", () => versions.length > 0);
  expect(versions).toEqual([0]);
});

test("a push or a pull that is not valid is refused", async () => {
  const t = await setup();
  const board = newId("b_");
  const me = t.client(board);
  const push = `${t.at}api/boards/${board}/push`;
  const rename = (id: number) => ({
    id,
    name: "renameBoard",
    args: { title: "x" },
  });
  const refused: [string, unknown, number][] = [
    [push, "{", 400],
    [push, { client: "c_1", mutations: [] }, 400],
    [push, { client: me.id, mutations: "x" }, 400],
    [
      push,
      {
        client: me.id,
        mutations: Array.from({ length: 101 }, (_, i) => rename(i + 1)),
      },
      400,
    ],
    [push, { client: me.id, mutations: [rename(1), rename(3)] }, 400],
    [push, { client: me.id, mutations: [rename(0)] }, 400],
    [push, { client: me.id, mutations: [{ id: 1, args: {} }] }, 400],
    [
      push,
      { client: me.id, mutations: [rename(1)], pad: "x".repeat(256 * 1024) },
      413,
    ],
    [
      `${t.at}api/boards/b_1/push`,
      { client: me.id, mutations: [rename(1)] },
      400,
    ],
    [
      `${t.at}api/boards/${board}/pull`,
      { client: me.id, version: -1, lastMutationId: 0 },
      400,
    ],
    [`${t.at}api/boards/${board}/pull`, { client: me.id, version: 0 }, 400],
  ];
  for (const [url, body, status] of refused) {
    expect([body, (await call(url, body)).status]).toEqual([body, status]);
  }
  expect(await count(t.sql, "boards")).toBe(0);
  expect((await fetch(`${t.at}health`)).status).toBe(200);
});

test("a client away longer than deletions are kept starts over", async () => {
  const t = await setup();
  const board = newId("b_");
  const me = t.client(board);
  const column = newId("col_");
  const [kept, gone] = [newId("card_"), newId("card_")];
  await me.push(
    me.next(
      ["createColumn", { id: column, title: "To do", after: null }],
      ["createCard", { id: kept, column, title: "kept", after: null }],
      ["createCard", { id: gone, column, title: "gone", after: null }],
    ),
  );
  await me.push(
    me.next(["deleteCard", { id: gone }], ["renameBoard", { title: "" }]),
  );
  expect((await me.pull(1)).json).toMatchObject({
    version: 2,
    deleted: [gone],
    reset: false,
  });

  await forget(t.sql, 30);
  expect(await count(t.sql, "rows where data is null")).toBe(1);
  await t.sql`update rows set changed_at = now() - interval '31 days' where data is null`;
  await t.sql`update rejections set at = now() - interval '31 days'`;
  await forget(t.sql, 30);
  expect(await count(t.sql, "rows where data is null")).toBe(0);
  expect(await count(t.sql, "rejections")).toBe(0);

  const away = (await me.pull(1)).json;
  expect(away).toMatchObject({
    version: 2,
    lastMutationId: 5,
    deleted: [],
    rejected: [],
    reset: true,
  });
  expect(away.rows.map((row: { id: string }) => row.id).sort()).toEqual(
    [column, kept].sort(),
  );
  expect((await me.pull(2)).json).toMatchObject({
    rows: [],
    deleted: [],
    reset: false,
  });
  // A version this board never had, as after its database was replaced
  expect((await me.pull(7)).json).toMatchObject({ version: 2, reset: true });
});
