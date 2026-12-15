# same-page

A kanban board that keeps working without a connection, for [Bun](https://bun.com) and
PostgreSQL.

An edit is saved on the device and shows at once. When there is a network, it goes to the
server, which applies it to PostgreSQL and tells everyone else on the board. Close the tab on
a plane, open it the next day, and the edits are still there. They leave as soon as the
network comes back.

> **Status: v0.1.** Tested with Bun 1.4.4, PostgreSQL 18 and Chrome 158 and 159.
> [`SPEC.md`](SPEC.md) says what it does and what it does not do, in full.

The board is the example. The point is the sync under it, small enough to read:

- **An edit is a function that runs twice.** A mutation is a name and its arguments. The
  browser runs its mutator to show the edit at once, and the server runs the same code on its
  own data. The server's result is the one that stays.
- **Saved before it is shown.** The mutation is in IndexedDB before the edit appears, so
  closing the tab loses nothing.
- **One process, one database.** The server keeps the truth in four tables and tells the
  tabs with `LISTEN`/`NOTIFY` and server-sent events. No replication slot, and no service
  besides the app's own process.
- **It opens without a network** after the first visit, from a service worker.
- **About 1,400 lines** of TypeScript for the sync, the server and the service worker, and
  about 800 for the board in React and plain CSS.

## Run it

```sh
docker compose up
```

The app is on `http://localhost:3000`. **New board** makes one at once, also offline. Its link
is the only way in: share the link.

Without Docker, with a PostgreSQL of your own:

```sh
bun install
DATABASE_URL=postgres://… bun start
```

The server creates its tables when it starts.

## What it promises

Each promise has a test, against a real PostgreSQL, and in Chrome for the ones that need a
browser.

1. **Saved before it is shown.** When an edit appears, its mutation is already stored in
   IndexedDB. Closing the tab, reloading or losing the network after that does not lose it.
2. **Applied once.** The server applies each mutation once, or rejects it once with a reason,
   however many times it arrives.
3. **In order.** The mutations of a client are applied in the order they were made.
4. **Every mutation ends**, as applied or rejected, once its client is online, whichever
   server process is killed and whenever.
5. **The same page.** When everyone is online and nobody edits, every screen shows exactly
   what the server has.
6. **It opens without a network**, and takes edits, after the first visit.
7. **The server decides.** A rejected edit disappears from the screen of its author, who is
   told why, and no one else ever sees it.
8. **Tabs agree.** Two tabs of one browser show each other's edits at once, also offline.
9. **Only the link opens a board.** A board id carries 122 random bits, no route lists
   boards, and a board that does not exist answers like an empty one.

When two people change the same field at the same time, the change the server applies last
wins, the whole field: characters are not merged. There are no accounts, a board holds up to
2,000 rows, and an edit lives only in the browser's storage until the server ends it, so a
browser that wipes that storage takes the edit with it.
[Section 4](SPEC.md#4-what-it-does-not-promise) lists everything it does not promise.

[`test/chaos.test.ts`](test/chaos.test.ts) checks promises 2, 4 and 5 together. Clients run
the real sync code with a store in memory against two server processes, while a `fetch`
drops requests and loses answers, servers are killed and started again every second, and
clients go offline and reopen their tabs. Each client also adds numbers to a counter, so a
mutation applied twice would show. In CI, 50 clients make 5,000 edits on one board; in seven
runs, 22 to 24 servers were killed, 5,400 to 9,300 requests were dropped, 800 to 1,050
answers were lost, and clients went offline 230 to 280 times. At the end every screen showed
the table, every counter was right, and every mutation was applied or rejected once.

[`test/browser.test.ts`](test/browser.test.ts) drives Chrome without a window. A board is
edited with the server down, the tab is closed and opened again with no network, from the
service worker, and the edits reach the server when it is back. It also uses the whole board
from the keyboard, finding every control by the name assistive technology gives it, and
moves cards and columns by dragging.

The tests are checked too: [`test/mutate.ts`](test/mutate.ts) breaks the app in 37 ways, one
at a time (no lock on the board, mutations applied again, an edit shown before it is stored,
no rebase after a pull, no service worker...), and expects a test to fail each time.

## How it works

A tab keeps the server's copy of the board in IndexedDB, and its pending mutations beside it.
What it shows is that copy with the pending mutations run on top, by the same mutators.

A push sends the pending mutations. The server applies them in one transaction that starts
by adding one to the board's version, which locks the board's row: the pushes of one board
commit one after another, in the order of their versions. Every row carries the version that
changed it last, so a pull asks for what changed after the version the tab has. The pull
also brings the last mutation of this client that the server ended, and the tab drops its
pending mutations up to it in the same step that stores what changed: the edit never leaves
the screen in between.

After a push, the server sends `NOTIFY` with the board's new version. Every process
`LISTEN`s and passes it to the event streams of that board, and a tab that hears a version it
does not have pulls. It also pulls every 30 seconds, in case a proxy cut the stream.

Cards and columns have a position: a text key that sorts between its neighbours. A move says
which card or column to go after, and the server computes the key again from the neighbours
it has.

On an Apple M2, with 1,995 rows on a board, a push of one edit takes 2.8 ms (median; 5.4 ms
at p95) and a pull of the whole board 3.3 ms. Chrome shows the board 140 to 210 ms after the
page starts to load, and an added card shows 70 to 110 ms after Enter, against 1 to 3 ms on
an empty board.

[Sections 6 to 8](SPEC.md#6-sync) have the details.

## Configuration

| Variable         | Default  | What it is                                    |
| ---------------- | -------- | --------------------------------------------- |
| `DATABASE_URL`   | required | The PostgreSQL database                       |
| `PORT`           | `3000`   | Where the app and the API listen              |
| `RETENTION_DAYS` | `30`     | How long deleted rows and rejections are kept |

Anyone who can reach the server can open a board whose link they have, create boards and
push mutations. It is meant for a network you control, or for a proxy in front that limits
requests.

## Development

```sh
bun install
bun run db      # PostgreSQL 18 in Docker, on port 54331
bun test        # 20 to 50 seconds, Chrome included
bun run mutate  # checks the tests, 5 to 6 minutes
bun check && bun fmt
```

The browser tests look for Chrome where macOS and Linux install it; `CHROME` names another
binary. `CHAOS_CLIENTS` and `CHAOS_EDITS` make the chaos test bigger: CI runs it with 50 and
100, and its tests take 65 to 100 seconds.

## License

MIT
