// The server's side of sync: the tables, push, pull, the event streams and forgetting.
import type { SQL } from "bun";
import { Board, type Data, type Mutators, run } from "./mutators.ts";

/** The channel of NOTIFY. Its payload is a board and its new version. */
export const CHANNEL = "same_page";

/** An answer that is not 200. */
export class Problem extends Error {
  status: number;
  extra: object;
  constructor(status: number, message: string, extra: object = {}) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}

// Applied in order by migrate(), each one once. A released migration is never edited.
const MIGRATIONS = [
  `create table boards (
     id text primary key,
     version bigint not null,
     -- Deleted rows up to this version are forgotten: a pull from before it starts over
     forgotten bigint not null default 0
   );
   create table rows (
     board text not null references boards,
     id text not null,
     data jsonb, -- null once deleted
     version bigint not null,
     changed_at timestamptz not null default now(),
     primary key (board, id)
   );
   create index rows_by_version on rows (board, version);
   create index rows_deleted on rows (changed_at) where data is null;
   create table clients (
     board text not null references boards,
     id text not null,
     last_mutation_id bigint not null,
     primary key (board, id)
   );
   create table rejections (
     board text not null,
     client text not null,
     mutation_id bigint not null,
     reason text not null,
     at timestamptz not null default now(),
     primary key (board, client, mutation_id),
     foreign key (board, client) references clients
   );
   create index rejections_by_age on rejections (at);`,
];

/** Creates or updates the tables. Safe from every instance at once. */
export async function migrate(sql: SQL) {
  await sql.begin(async (tx) => {
    await tx`select pg_advisory_xact_lock(hashtext('same-page'))`;
    await tx`create table if not exists migrations (
      version int primary key,
      applied_at timestamptz not null default now()
    )`;
    const [row] =
      await tx`select coalesce(max(version), 0)::int as version from migrations`;
    for (
      let version: number = row.version;
      version < MIGRATIONS.length;
      version++
    ) {
      await tx.unsafe(MIGRATIONS[version]!);
      await tx`insert into migrations (version) values (${version + 1})`;
    }
  });
}

const CLIENT = /^c_[0-9a-f]{32}$/;

type Pushed = {
  client: string;
  mutations: { id: number; name: string; args: unknown }[];
};

function pushed(body: any): Pushed {
  if (!CLIENT.test(body?.client))
    throw new Problem(400, "the client id is not valid");
  const { mutations } = body;
  if (!Array.isArray(mutations) || mutations.length > 100) {
    throw new Problem(400, "mutations must be a list of 100 or fewer");
  }
  const first = mutations[0]?.id;
  mutations.forEach((mutation, i) => {
    if (
      !Number.isSafeInteger(mutation?.id) ||
      mutation.id < 1 ||
      mutation.id !== first + i ||
      typeof mutation.name !== "string"
    ) {
      throw new Problem(
        400,
        "mutations need a name and consecutive ids from 1",
      );
    }
  });
  return body;
}

/** Thrown to roll back a push with nothing new in it. */
class Ended {
  lastMutationId: number;
  constructor(lastMutationId: number) {
    this.lastMutationId = lastMutationId;
  }
}

/** Applies the mutations of a client that the server has not ended yet, in one transaction. */
export async function push(
  sql: SQL,
  mutators: Mutators,
  board: string,
  body: unknown,
) {
  const { client, mutations } = pushed(body);
  try {
    return await sql.begin(async (tx) => {
      // Locks the board's row until commit, so the pushes of one board commit in the order
      // of their versions and a pull never takes a version before the ones under it
      const [{ version }] = await tx`
        insert into boards (id, version) values (${board}, 1)
        on conflict (id) do update set version = boards.version + 1
        returning version`;
      const [known] = await tx`
        select last_mutation_id from clients where board = ${board} and id = ${client}`;
      const last = Number(known?.last_mutation_id ?? 0);
      const fresh = mutations.filter((mutation) => mutation.id > last);
      if (fresh.length === 0) throw new Ended(last);
      if (fresh[0]!.id !== last + 1) {
        throw new Problem(409, "a mutation is missing before this push", {
          expected: last + 1,
        });
      }

      const rows = new Map<string, Data>();
      for (const row of await tx`
        select id, data from rows where board = ${board} and data is not null`) {
        rows.set(row.id, row.data);
      }
      const copy = new Board(rows);
      const rejected = [];
      for (const { id, name, args } of fresh) {
        const reason = run(copy, mutators, name, args);
        if (reason) rejected.push({ board, client, mutation_id: id, reason });
      }

      const changed = [...copy.changes].map(([id, data]) => ({
        board,
        id,
        data,
        version,
      }));
      if (changed.length > 0) {
        await tx`
          insert into rows ${tx(changed)} on conflict (board, id) do update
          set data = excluded.data, version = excluded.version, changed_at = now()`;
      }
      const lastMutationId = fresh.at(-1)!.id;
      await tx`
        insert into clients (board, id, last_mutation_id)
        values (${board}, ${client}, ${lastMutationId})
        on conflict (board, id) do update set last_mutation_id = excluded.last_mutation_id`;
      if (rejected.length > 0) await tx`insert into rejections ${tx(rejected)}`;
      await tx.notify(CHANNEL, `${board} ${version}`);
      return { lastMutationId };
    });
  } catch (error) {
    if (error instanceof Ended) return { lastMutationId: error.lastMutationId };
    throw error;
  }
}

const whole = (value: unknown) =>
  Number.isSafeInteger(value) && (value as number) >= 0;

/** What changed on a board since a version, read from one snapshot. */
export async function pull(sql: SQL, board: string, body: any) {
  if (!CLIENT.test(body?.client))
    throw new Problem(400, "the client id is not valid");
  if (!whole(body.version) || !whole(body.lastMutationId)) {
    throw new Problem(400, "version and lastMutationId must be whole numbers");
  }
  const { client, version, lastMutationId } = body as {
    client: string;
    version: number;
    lastMutationId: number;
  };
  return sql.begin("isolation level repeatable read read only", async (tx) => {
    // A board that does not exist answers like an empty one
    const [found] =
      await tx`select version, forgotten from boards where id = ${board}`;
    const current = Number(found?.version ?? 0);
    // A copy from a version this board never had, as after the database was replaced,
    // starts over too
    const reset = version < Number(found?.forgotten ?? 0) || version > current;
    const changed = await tx`
      select id, data from rows
      where board = ${board} and version > ${reset ? 0 : version}
        and (data is not null or ${!reset})`;
    const [me] = await tx`
      select last_mutation_id from clients where board = ${board} and id = ${client}`;
    const rejected = await tx`
      select mutation_id, reason from rejections
      where board = ${board} and client = ${client} and mutation_id > ${lastMutationId}
      order by mutation_id`;
    return {
      version: current,
      lastMutationId: Number(me?.last_mutation_id ?? 0),
      rows: changed
        .filter((row: any) => row.data !== null)
        .map(({ id, data }: any) => ({ id, data })),
      deleted: changed
        .filter((row: any) => row.data === null)
        .map((row: any) => row.id),
      rejected: rejected.map((row: any) => ({
        id: Number(row.mutation_id),
        reason: row.reason,
      })),
      reset,
    };
  });
}

/** The board's version, 0 when it does not exist. */
export async function version(sql: SQL, board: string) {
  const [found] = await sql`select version from boards where id = ${board}`;
  return Number(found?.version ?? 0);
}

/**
 * Removes deleted rows and rejections older than `days`. Each board keeps the version up to
 * which its deletions are gone, in the same statement, so no pull sees one without the other.
 */
export async function forget(sql: SQL, days: number) {
  await sql`
    with gone as (
      delete from rows
      where data is null and changed_at < now() - make_interval(days => ${days}::int)
      returning board, version
    )
    update boards set forgotten = greatest(forgotten, last)
    from (select board, max(version) as last from gone group by board) as g
    where boards.id = g.board`;
  await sql`delete from rejections where at < now() - make_interval(days => ${days}::int)`;
}

/** The event streams open in this process, by board. */
export function createEvents() {
  const streams = new Map<string, Set<ReadableStreamDefaultController>>();
  let closed = false;
  const encoder = new TextEncoder();
  const drop = (board: string, stream: ReadableStreamDefaultController) => {
    const open = streams.get(board);
    open?.delete(stream);
    if (open?.size === 0) streams.delete(board);
  };
  const send = (
    board: string,
    stream: ReadableStreamDefaultController,
    text: string,
  ) => {
    try {
      stream.enqueue(encoder.encode(text));
    } catch {
      drop(board, stream); // the other end went away
    }
  };
  // A comment line keeps the proxies in between from closing a quiet stream. Bun's own
  // timeout is turned off for each stream where it is opened
  const beat = setInterval(() => {
    for (const [board, open] of streams)
      for (const stream of open) send(board, stream, ":\n\n");
  }, 15_000);

  return {
    /** A stream of the board's versions that starts with the current one. */
    open(board: string, version: number) {
      // Once closed, a stream opened in the moment before the server stops listening would
      // stay open and keep it from stopping
      if (closed) return new Response(null, { status: 503 });
      let self: ReadableStreamDefaultController;
      const body = new ReadableStream({
        start(stream) {
          self = stream;
          if (!streams.has(board)) streams.set(board, new Set());
          streams.get(board)!.add(stream);
          send(board, stream, `data: ${version}\n\n`);
        },
        cancel: () => drop(board, self),
      });
      return new Response(body, {
        headers: {
          "content-type": "text/event-stream",
          "cache-control": "no-store",
        },
      });
    },

    /** Sends a payload of the channel to the streams of its board. */
    announce(payload: string) {
      const [board = "", version] = payload.split(" ");
      for (const stream of streams.get(board) ?? []) {
        send(board, stream, `data: ${version}\n\n`);
      }
    },

    close() {
      closed = true;
      clearInterval(beat);
      for (const open of streams.values()) {
        for (const stream of open) {
          try {
            stream.close();
          } catch {}
        }
      }
      streams.clear();
    },
  };
}
