# same-page: specification of version 0.1

**Status: implemented in version 0.1.** This document says what the app does, what it does not
do, and how its promises are tested. It was written before the code, and changed with it
where the code showed it wrong. [Open questions](#12-open-questions) has the answers found
since, and what is still undecided.

## 1. What it is

A kanban board that keeps working without a connection. An edit is saved on the device and
shows at once. When there is a network, it goes to the server, which applies it to
PostgreSQL and tells everyone else on the board. Close the tab on a plane, open it the next
day, and the edits are still there. They leave as soon as the network comes back.

The board is the example. The point is the sync under it, small enough to read: an edit is a
function that the browser and the server run with the same code, the browser keeps its copy
in IndexedDB, and the server keeps the truth in four tables.

|          |                                                               |
| -------- | ------------------------------------------------------------- |
| Runtime  | Bun 1.4.4 or later, TypeScript                                |
| Database | PostgreSQL 18                                                 |
| Browser  | React 19, IndexedDB, a service worker                         |
| Others   | None at runtime besides React. The browser tests drive Chrome |

It does not use [skip-locked](https://github.com/DuranEmilio/skip-locked): nothing here waits
to run later. What it shares with it and with
[signed-and-delivered](https://github.com/DuranEmilio/signed-and-delivered) is the stack and
the habit of proving its promises by killing processes.

## 2. Concepts

- **Board**: what people share: a title and columns of cards. Its id is in its link, and the
  link is the only key.
- **Row**: the board's title, a column or a card. A JSON object with an id.
- **Client**: one browser on one board. It has a random id and numbers its mutations 1, 2,
  3...
- **Mutation**: one edit, as a name and its arguments, such as
  `moveCard { id, column, after }`.
- **Mutator**: the function that applies a mutation to a board. The same code runs in the
  browser and on the server.
- **Pending**: a mutation that the server has not ended yet.
- **Version**: a counter of each board that grows by one with every push that changes it.
  Every row carries the version that changed it last.

## 3. What it promises

Each of these has a test (section 9).

1. **Saved before it is shown.** When an edit appears on the screen, its mutation is already
   stored in IndexedDB. Closing the tab, reloading or losing the network after that does not
   lose it.
2. **Applied once.** The server applies each mutation of a client once, or rejects it once
   with a reason, however many times it arrives: a lost response, a repeated push, two tabs
   pushing at the same moment.
3. **In order.** The server applies the mutations of a client in the order they were made,
   and none before the previous one has ended.
4. **Every mutation ends.** Once its client is online, a pending mutation ends as applied or
   rejected. None is lost and none waits forever, whichever server process is killed and
   whenever.
5. **The same page.** When the clients of a board are online and nobody edits, every one of
   them shows exactly what the server has.
6. **It opens without a network.** After the first visit, a board opens and takes edits with
   no connection at all.
7. **The server decides.** The server runs every mutation with its own copy of the mutator,
   on its own data, and checks its arguments. Until then a screen is provisional. A rejected
   mutation disappears from the screen of its author, who is told why, and no one else ever
   sees it.
8. **Tabs agree.** Two tabs of one browser on one board show each other's edits at once, also
   without a network.
9. **Only the link opens a board.** A board id carries 122 random bits and no route lists
   boards. A board that does not exist answers like an empty one, so ids cannot be probed.

## 4. What it does not promise

- **Merged text.** When two people change the same field at the same time, the change the
  server applies last wins, the whole field. Characters are not merged: CRDTs such as Yjs and
  Automerge do that.
- **Accounts.** Anyone with the link reads and edits the board. There are no names, no
  permissions and no list of who is looking.
- **Edits on a device whose browser wipes them.** A pending edit lives in the browser's
  storage until the server ends it. If the browser deletes that storage, the pending edits go
  with it: when someone clears the site's data, when a private window closes, when the disk
  is full, or in Safari, which erases the storage of a site that was not used during 7 days of
  browsing (open question 2). The app asks for persistent storage and always shows how many
  edits are waiting.
- **History or undo.**
- **Limits per client.** Anyone who can reach the server can create boards and push
  mutations as fast as they like. It is meant for a network you control, or for a proxy in
  front that limits requests.
- **Big boards.** A board holds up to 2,000 rows, and every device and every push load all of
  it.
- **Old browsers.** It needs IndexedDB, service workers, BroadcastChannel and Web Locks:
  current Chrome, Edge, Firefox and Safari.

## 5. The board

- **Home**: "New board" makes one at once, also offline, and opens its link. Below it, the
  boards opened on this device.
- **Board**: its title, columns from left to right, cards from top to bottom. Add, rename,
  reorder and delete columns. Add, edit, move and delete cards. Moving works by dragging and
  from a menu that a keyboard reaches.
- **Status**: `Synced` when nothing is pending, `Saving…` while edits are pending and the
  server answers, and `Offline · 3 edits waiting` when the last request did not reach it, or
  `Offline` with nothing pending.
- **Rejected edits**: a notice says what was not applied and why, such as "Your move of 'Fix
  login' was not applied: the card was deleted."

### Mutations

| Mutation       | Arguments                          | Rejected when                                                                                       |
| -------------- | ---------------------------------- | --------------------------------------------------------------------------------------------------- |
| `renameBoard`  | `title`                            | The title is not valid                                                                              |
| `createColumn` | `id`, `title`, `after`             | The id is not valid or exists, the title is not valid, the board is full                            |
| `renameColumn` | `id`, `title`                      | The column does not exist, the title is not valid                                                   |
| `moveColumn`   | `id`, `after`                      | The column does not exist                                                                           |
| `deleteColumn` | `id`                               | Never. Its cards go with it, and a deleted column is nothing to do                                  |
| `createCard`   | `id`, `column`, `title`, `after`   | The column does not exist, the id is not valid or exists, the title is not valid, the board is full |
| `editCard`     | `id`, and `title` or `description` | The card does not exist, a field is not valid                                                       |
| `moveCard`     | `id`, `column`, `after`            | The card or the column does not exist                                                               |
| `deleteCard`   | `id`                               | Never. A deleted card is nothing to do                                                              |

- Ids come from the client, so a card made offline already has its id: a prefix (`col_`,
  `card_`) and a random UUID without dashes, in lowercase. An id of another form is not
  valid, so a column cannot take the id of the board's title, which is the row `board`.
- Titles have 1 to 200 characters and a description up to 10,000. A board is full at 2,000
  rows.
- `editCard` changes only the fields it carries, so a new title does not undo someone else's
  new description.
- `after` is the id of the column or card to go after, or `null` for the first place. Every
  column and card has a position: a text key that sorts between its neighbours. The mutator
  computes it from the neighbours where it runs, so the server puts a card after the card the
  person chose, also when positions changed meanwhile. When that neighbour is no longer
  there, the card goes last. Two equal keys sort by id. Keys grow when many cards go into the
  same place, and this version does not shorten them.

### At the same time

| Two people, at the same time...                              | What every screen ends with                                                                 |
| ------------------------------------------------------------ | ------------------------------------------------------------------------------------------- |
| move the same card                                           | The card where the move applied last put it                                                 |
| one edits a card, the other deletes it                       | No card. If the edit is applied after the deletion, its author is told it was not applied   |
| one moves a card into a column, the other deletes the column | If the move came first, the card is deleted with the column. If after, the move is rejected |
| change the title of a card                                   | The title applied last                                                                      |
| one changes the title, the other the description             | Both changes                                                                                |
| add a card after the same card                               | Both cards, one under the other                                                             |

"Last" is the order in which the server applies pushes, not the clocks of the devices. No
clock decides anything.

## 6. Sync

JSON over HTTP, and a stream of events.

| Route                           | What it does                                                   |
| ------------------------------- | -------------------------------------------------------------- |
| `POST /api/boards/:board/push`  | Applies pending mutations of a client                          |
| `POST /api/boards/:board/pull`  | The changes of a board since a version                         |
| `GET /api/boards/:board/events` | Server-sent events: the board's version, every time it changes |
| `GET /health`                   | `200` when the database answers                                |

Every other route serves the app. A board id is `b_` and a random UUID without dashes, and a
client id is `c_` and another.

### Push

```http
POST /api/boards/b_9f2c4e0a7d1b4c3e8a5f6b7c8d9e0f1a/push
Content-Type: application/json

{
  "client": "c_1b7e9d2f3a4c4b5d8e6f7a8b9c0d1e2f",
  "mutations": [
    { "id": 8, "name": "moveCard",
      "args": { "id": "card_5e1d…", "column": "col_a07c…", "after": "card_88b2…" } },
    { "id": 9, "name": "editCard",
      "args": { "id": "card_5e1d…", "title": "Fix login on Safari" } }
  ]
}
```

```json
{ "lastMutationId": 9 }
```

- Mutations go in order with consecutive ids: at most 100 per push and 256 KiB per body.
- A mutation the server already ended is skipped. One that would leave a gap stops the push
  with `409` and the id the server expects. Only a bug, or a database restored from a backup
  (open question 7), causes that.
- The first push that names a board creates it.
- The answer changes nothing on the screen yet. The client drops its pending mutations when a
  pull brings their effect, so the screen never shows a state between the two.

### Pull

```json
{
  "client": "c_1b7e9d2f3a4c4b5d8e6f7a8b9c0d1e2f",
  "version": 41,
  "lastMutationId": 7
}
```

```json
{
  "version": 44,
  "lastMutationId": 9,
  "rows": [
    {
      "id": "card_5e1d…",
      "data": {
        "kind": "card",
        "column": "col_a07c…",
        "title": "Fix login on Safari",
        "description": "",
        "position": "a0V"
      }
    }
  ],
  "deleted": ["card_31f0…"],
  "rejected": [{ "id": 8, "reason": "the card was deleted" }],
  "reset": false
}
```

- The request says what the client has: the version of its copy and the last mutation of its
  own it knows has ended.
- `rows` and `deleted` are what changed after that version.
- `lastMutationId` is the last mutation of this client that the server ended. The client
  drops its pending mutations up to it.
- `rejected` holds this client's rejections after the `lastMutationId` it sent.
- `reset` says the client was away longer than the server keeps deletions, or has a version
  the board never had, as after its database was replaced. Then `rows` brings the whole
  board and the client replaces its copy. Its pending mutations stay.

### Events

Each event is the board's new version, `data: 44`, and the first is the version when the
stream opens. The client pulls when one arrives. It
also pulls when the browser gets online, when the tab gets focus, and every 30 seconds, in
case a proxy cut the stream.

## 7. In the browser

### What is stored

One IndexedDB database, `same-page`:

| Store     | Key                   | What                                                                      |
| --------- | --------------------- | ------------------------------------------------------------------------- |
| `boards`  | board                 | Its client id, the version of its copy, the next mutation id, when opened |
| `rows`    | board and row id      | The server's copy of each row                                             |
| `pending` | board and mutation id | The name and the arguments                                                |

### An edit

1. The tab runs the mutator on a copy of what it shows. If the mutator rejects it, for
   instance because the card is no longer there, nothing is stored and the person is told.
2. In one IndexedDB transaction it takes the next mutation id from `boards` and stores the
   mutation in `pending`. IndexedDB runs transactions on the same store one after another, so
   two tabs never take the same id.
3. Only when that transaction completes, the edit shows, and the other tabs hear about it on
   a BroadcastChannel.
4. If there is a network, a push starts.

### What a tab shows

The server's copy, with the pending mutations run on top of it in order, by the same
mutators. After every pull the tab computes it again: the new copy, without the mutations
that ended, and the rest run again on top. A pending mutation that no longer applies, because
someone deleted its card, is left out until the server rejects it.

### Pushing

A push holds a Web Lock named after the board, so two tabs do not send the same mutations at
the same moment. Promise 2 does not depend on it: it only saves requests. After a network
failure the push is tried again after 1 second, then twice as long each time up to 30
seconds, and at once when the browser says it is online.

### Opening offline

A service worker keeps the app's files: the page, its scripts, its styles and its fonts. It
serves them from its cache first and fetches a new version in the background, which takes
over the next time the app opens. Requests to `/api` always go to the network. The first edit
on a device asks for persistent storage.

## 8. On the server

### Tables

| Table        | What a row is       | Worth noting                                                                                           |
| ------------ | ------------------- | ------------------------------------------------------------------------------------------------------ |
| `boards`     | A board             | Its version, and the version up to which its deletions were forgotten                                  |
| `rows`       | A row of a board    | The data as JSON, `null` once deleted. The version that changed it last. An index on board and version |
| `clients`    | A client            | Its board, and the last of its mutations the server ended                                              |
| `rejections` | A rejected mutation | The client, the mutation id, the reason, when                                                          |

### A push is one transaction

1. Add one to the board's version, creating the board if it is new. That locks the board's
   row, so the pushes of one board run one after another.
2. Read the client's last mutation id and load the whole board into memory.
3. Run each new mutation on that copy with the same mutators as the browser. A mutator that
   throws rejects its mutation: a `Rejected` error carries its reason, and any other error is
   recorded as `server error` and logged. The changes of a rejected mutation are discarded
   and the next one runs.
4. Write the rows that changed with the new version, the client's last mutation id and the
   rejections, commit, and `NOTIFY` with the board and its version.

A push whose mutations were all ended before changes nothing and is rolled back. An error of
the database, such as a lost connection, is not a rejection: the push fails as a whole with
`500`, nothing of it stays, and the client sends it again.

### Why the lock

The version comes from the board's row while it is locked, so the versions of one board are
committed in order. Without the lock, a push could take version 10 and commit after another
push took 11. A client that pulled in between would have version 11, would believe it had
everything before it, and would never get the change of version 10. A test exists to catch
exactly that (section 9).

The cost is that pushes to one board wait for each other. Each one is short, because it
holds no network request and the board is small.

### A pull reads one snapshot

A pull reads the board's version, the rows that changed, the client's last mutation id and
its rejections in one repeatable-read transaction, so what it sends belongs to the version it
names.

### Several processes

`bun start` serves the app and the API. Several instances can run against one database: the
board's lock orders their pushes, and every instance `LISTEN`s, so a push on one reaches the
event streams on all of them.

### Forgetting

Every hour, deleted rows and rejections older than `RETENTION_DAYS` are removed, and each
board remembers the version up to which it forgot deletions. A pull from before that version
gets `reset`. Clients are never removed: a client that comes back after a year still has its
mutations applied once.

## 9. How the promises are tested

The tests run against a real PostgreSQL. The chaos test and the test of events across
processes run the server in processes of their own and kill them with `SIGKILL`; the others
run it in the test's process.

The protocol, in Bun:

- **2 and 3.** The same push sent twice, and from many connections at once, is applied once.
  A push with a gap gets `409` and changes nothing. A push with a mutation that throws in the
  middle rejects that one and applies the ones after it.
- **5: a pull misses nothing.** Many clients push to one board at once while another one
  pulls in a loop and builds its copy only from what its pulls bring. At the end its copy
  equals the table. Without the board's lock this test fails.
- **7.** Mutations with arguments that are not valid, or for a card that was deleted, are
  rejected, and the reason reaches the pull of their client and of no one else.
- **9.** No route lists boards, and a board that does not exist pulls as an empty one.

The chaos test, in Bun. Twenty clients run the real client code (the sync loop, the
mutators, what a tab shows) with a store in memory instead of IndexedDB, against two server
processes. While they edit one board at random:

- the `fetch` the clients use drops requests before they leave, and loses answers after the
  server sent them;
- server processes are killed with `SIGKILL` and started again;
- clients go offline for a while, and restart keeping only their store, as a closed tab does.

The clients also make a mutation that exists only in the tests: it adds a number to a
counter, so a mutation applied twice would show. At the end, with everyone online and quiet,
every client shows exactly what the table has, each counter equals the sum of its applied
additions, and every mutation each client stored was applied once or rejected once.

The browser, in headless Chrome driven over the DevTools protocol:

- **1 and 6.** Open a board, cut the network, edit, close the tab and open the board again,
  still offline: the app opens and the edits are there. With the network back they reach the
  server, and a second browser profile shows them.
- **8.** Two tabs without a network: an edit in one shows in the other.
- **5.** Two profiles edit one board while one of them is offline. After it reconnects both
  show the same thing, and the same as the table.

A check of the tests: a script breaks the code in a list of ways, one at a time (no board
lock, ended mutations not skipped, pending mutations dropped on the push's answer, an edit
shown before it is stored, no rebase after a pull, no service worker), and expects a test to
fail each time.

## 10. Configuration

| Variable         | Default  | What it is                                    |
| ---------------- | -------- | --------------------------------------------- |
| `DATABASE_URL`   | required | The PostgreSQL database                       |
| `PORT`           | `3000`   | Where the app and the API listen              |
| `RETENTION_DAYS` | `30`     | How long deleted rows and rejections are kept |

The server creates and updates its tables when it starts. `docker compose up` starts it with
its database.

## 11. Later

- A demo that anyone can open, next to the one of signed-and-delivered.
- Accounts, private boards, and who is looking.
- Text merged character by character.
- Undo and history.
- Shorter position keys.
- Boards bigger than memory, synced in parts.

## 12. Open questions

1. **The name.** `same-page` is free on npm: every device ends on the same page.
   _Kept._ It names promise 5, the one the rest serve, as the names of signed-and-delivered
   and skip-locked say what they guarantee. It does not say "offline": the first line of the
   README does. It was still free on npm when this was answered, and nothing is published.
2. **Does Safari keep the storage of a site that got persistent storage?** WebKit says it
   grants it based on signs such as the site being added to the Home Screen. To be tried in
   Safari before promising anything beyond section 4.
   _Still open, for how long Safari keeps it._ Safari 26.5 was tried with a script over
   safaridriver and by hand: a board takes edits with the server down, opens again from the
   service worker after its tab closed, two tabs show each other's edits, and dragging works.
   The site did not get persistent storage: `navigator.storage.persisted()` was false after
   the app asked for it, in a normal window as in an automated one. Pending edits last as
   long as Safari keeps the site's storage, which was not measured. The keyboard in Safari
   and Firefox were not tried; the tests drive Chrome only.
3. **2,000 rows, and the whole board loaded on every push.** It keeps the server's code the
   same as the browser's. Is that ceiling right for a demo?
   _Yes._ Measured on an Apple M2 with 1,995 rows: a push of one edit takes 2.8 ms (median,
   5.4 ms at p95) and a pull of the whole board 3.3 ms. Chrome shows the board 140 to 210 ms
   after the page starts to load, and an added card 70 to 110 ms after Enter, against 1 to
   3 ms on an empty board: a tab reads its whole copy again after every edit, and draws the
   board again.
4. **A rejection is shown only to its author.** No one else saw the edit. The other choice is
   a log of the board for everyone.
   _Only to its author._ A log for everyone belongs with history, in section 11.
5. **Events or a WebSocket.** Server-sent events are plain HTTP and reconnect by themselves,
   but some proxies hold them back. To be checked behind the proxy of the demo.
   _Events, until the demo says otherwise._ Bun 1.4.4 closes a connection that is quiet for
   10 seconds (measured), so a stream turns its own timeout off and sends a comment line
   every 15 seconds for the proxies in between. A tab whose stream is cut still pulls every
   30 seconds. There is no demo yet to check it behind.
6. **Where the demo runs.** _Still open_, like the demo (section 11).
7. **A database restored from a backup.** A client whose pending mutations come after the
   last one the restored database has for it gets `409` on every push. A pull resets its copy
   but not its mutation ids, so those mutations never end. Promise 4 assumes the database
   keeps what it committed. A client could start over instead: a new client id, and its
   pending mutations numbered again from 1.

## Prior art

- [Zero](https://zero.rocicorp.dev), by Rocicorp, reached 1.0 in 2026. It is server
  authoritative too: mutators run on the device and then on the server, which wins. A service
  called zero-cache keeps a replica of PostgreSQL through logical replication and sends each
  client the rows its queries need.
- [Replicache](https://doc.replicache.dev), the same team's earlier engine, describes the
  push and pull with a last mutation id per client that this project follows.
- [ElectricSQL](https://electric-sql.com) streams parts of PostgreSQL to clients over HTTP.
  Writes go through an API of your own.
- [PowerSync](https://powersync.com) syncs PostgreSQL to SQLite on the device.
- [Yjs](https://yjs.dev) and [Automerge](https://automerge.org) are CRDTs: devices merge
  without a server deciding, character by character, which suits text.

This project is a small version of the server-authoritative model: short enough to read,
with no replication slot and no service besides the app's own process.
