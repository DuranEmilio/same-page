import { SQL, type Server } from "bun";
import app from "./client/index.html";
import { mutators as all, type Mutators } from "./mutators.ts";
import {
  CHANNEL,
  createEvents,
  forget,
  migrate,
  Problem,
  pull,
  push,
  version,
} from "./server.ts";

const LIMIT = 256 * 1024; // bytes of a request body
const BOARD = /^b_[0-9a-f]{32}$/;

type Handler = (
  board: string,
  request: Request,
  server: Server<undefined>,
) => Promise<object>;

async function json(request: Request) {
  const text = await request.text();
  if (Buffer.byteLength(text) > LIMIT) {
    throw new Problem(413, "the body is larger than 256 KiB");
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new Problem(400, "the body is not JSON");
  }
}

/**
 * Serves the app and its API on `port` (0: any free one). The tests pass mutators of their
 * own besides the app's.
 */
export async function start({
  sql,
  port,
  mutators = all,
  retentionDays = 30,
}: {
  sql: SQL;
  port: number;
  mutators?: Mutators;
  retentionDays?: number;
}) {
  await migrate(sql);
  // No page imports the service worker, so Bun does not bundle it with the app
  const built = await Bun.build({
    entrypoints: [`${import.meta.dir}/client/sw.ts`],
    target: "browser",
    minify: true,
  });
  if (!built.success)
    throw new AggregateError(built.logs, "the service worker did not build");
  const worker = await built.outputs[0]!.text();
  const events = createEvents();
  // Every instance listens, so a push on one reaches the streams on all of them. Without
  // LISTEN (a pooler in transaction mode) the clients still pull every 30 seconds
  const subscription = await sql.listen(CHANNEL, events.announce);
  let forgetting = forget(sql, retentionDays).catch(console.error);
  const hourly = setInterval(
    () => {
      forgetting = forget(sql, retentionDays).catch(console.error);
    },
    60 * 60 * 1000,
  );

  const missing = () =>
    Response.json({ error: "no such route" }, { status: 404 });
  const api =
    (handler: Handler) =>
    async (
      request: Request & { params: { board: string } },
      server: Server<undefined>,
    ) => {
      try {
        const { board } = request.params;
        if (!BOARD.test(board))
          throw new Problem(400, "the board id is not valid");
        const result = await handler(board, request, server);
        return result instanceof Response ? result : Response.json(result);
      } catch (error) {
        if (error instanceof Problem) {
          return Response.json(
            { error: error.message, ...error.extra },
            { status: error.status },
          );
        }
        // A database error is not a rejection: nothing of the push stays, and it comes again
        console.error(error);
        return Response.json(
          { error: "something failed on the server" },
          { status: 500 },
        );
      }
    };

  const server = Bun.serve({
    port,
    development: false,
    // The API answers 413 above 256 KiB. This stops a body that never says its size
    maxRequestBodySize: 1024 * 1024,
    routes: {
      "/api/boards/:board/push": {
        POST: api(async (board, request) =>
          push(sql, mutators, board, await json(request)),
        ),
      },
      "/api/boards/:board/pull": {
        POST: api(async (board, request) =>
          pull(sql, board, await json(request)),
        ),
      },
      "/api/boards/:board/events": {
        GET: api(async (board, request, server) => {
          server.timeout(request, 0); // the stream stays open while it is quiet
          return events.open(board, await version(sql, board));
        }),
      },
      "/health": async () => {
        try {
          await sql`select 1`;
          return new Response("ok");
        } catch {
          return new Response("the database does not answer", { status: 503 });
        }
      },
      // At the root, so its scope is the whole app
      "/sw.js": new Response(worker, {
        headers: {
          "content-type": "text/javascript",
          "cache-control": "no-cache",
        },
      }),
      "/api": missing,
      "/api/*": missing,
      // Every other route serves the app, which reads the board from the path
      "/*": app,
    },
    fetch: missing,
  });

  return {
    server,
    async stop() {
      clearInterval(hourly);
      // The streams first: the server waits for the requests on their way to end
      events.close();
      await server.stop();
      await forgetting;
      await subscription.unlisten();
    },
  };
}

if (import.meta.main) {
  const { DATABASE_URL } = Bun.env;
  if (!DATABASE_URL) throw new Error("DATABASE_URL is required");
  const whole = (name: string, fallback: number, least: number) => {
    const value = Number(Bun.env[name] ?? fallback);
    if (!Number.isInteger(value) || value < least) {
      throw new Error(`${name} must be a whole number, ${least} or more`);
    }
    return value;
  };
  // Everything is read before anything is opened, so a wrong value stops the start
  const port = whole("PORT", 3000, 0);
  const retentionDays = whole("RETENTION_DAYS", 30, 1);

  const sql = new SQL(DATABASE_URL);
  const app = await start({ sql, port, retentionDays });
  console.log(`same-page is listening on ${app.server.url}`);

  let stopping = false;
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    process.on(signal, async () => {
      if (stopping) return;
      stopping = true;
      await app.stop();
      await sql.close();
      process.exit(0);
    });
  }
}
