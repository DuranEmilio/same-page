// Checks the tests: breaks one promise at a time in a copy of the app and expects a test to
// fail. Needs the same PostgreSQL as the tests, and Chrome for the breakages in the browser.
// `bun run mutate lock` runs only the mutations with "lock" in their name.
import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const project = join(import.meta.dir, "..");
const copy = mkdtempSync(join(tmpdir(), "same-page-mutate-"));
for (const item of ["src", "test", "package.json", "tsconfig.json"]) {
  cpSync(join(project, item), join(copy, item), { recursive: true });
}
symlinkSync(join(project, "node_modules"), join(copy, "node_modules"));
// Chrome's profiles go here too, so every process the tests start names the copy
const temporary = join(copy, "tmp");
mkdirSync(temporary);

type Mutation = [name: string, file: string, ...swaps: [string, string][]];
const mutators = "src/mutators.ts";
const server = "src/server.ts";
const main = "src/main.ts";
const sync = "src/client/sync.ts";
const worker = "src/client/sw.ts";
const app = "src/client/app.tsx";

// The tests that cover each file. The chaos test runs the code of sync.ts too
const tests: Record<string, string[]> = {
  [mutators]: ["test/mutators.test.ts"],
  [server]: ["test/server.test.ts"],
  [main]: ["test/server.test.ts"],
  [sync]: ["test/sync.test.ts", "test/chaos.test.ts"],
  [worker]: ["test/browser.test.ts"],
  [app]: ["test/browser.test.ts"],
};

// ponytail: the mutations find their place by exact text, so a change in src/ can leave
// one without a target. It is reported and fails the run.
const mutations: Mutation[] = [
  // The list of SPEC.md section 9
  [
    "no board lock",
    server,
    [
      "const [{ version }] = await tx`\n        insert into boards",
      "const [{ version }] = await sql`\n        insert into boards",
    ],
  ],
  [
    "ended mutations not skipped",
    server,
    ["mutations.filter((mutation) => mutation.id > last)", "mutations"],
    ["if (fresh[0]!.id !== last + 1) {", "if (fresh[0]!.id > last + 1) {"],
  ],
  [
    "pending mutations dropped on the push's answer",
    sync,
    [
      "      this.#pushFailures = 0;\n",
      "      this.#pushFailures = 0;\n      this.#pending = this.#pending.filter((m) => m.id > batch.at(-1)!.id);\n      this.#render();\n",
    ],
  ],
  [
    "an edit shown before it is stored",
    sync,
    [
      "      if (reason) return reason;\n      await this.#options.store.add(",
      "      if (reason) return reason;\n      this.view = trial;\n      this.#changed();\n      await this.#options.store.add(",
    ],
  ],
  [
    "no rebase after a pull",
    sync,
    [
      "      await this.#load();\n      // Another tab moved the copy meanwhile",
      "      await this.#load();\n      this.view = new Board(this.#rows);\n      this.#changed();\n      // Another tab moved the copy meanwhile",
    ],
  ],
  [
    "no service worker",
    app,
    ['void navigator.serviceWorker?.register("/sw.js");', ""],
  ],
  // 2. Applied once, and 3. In order
  [
    "a push with a gap is applied",
    server,
    ["if (fresh[0]!.id !== last + 1) {", "if (false) {"],
  ],
  [
    "a rejected mutation stops the ones after it",
    server,
    [
      "if (reason) rejected.push({ board, client, mutation_id: id, reason });",
      "if (reason) {\n          rejected.push({ board, client, mutation_id: id, reason });\n          break;\n        }",
    ],
  ],
  [
    "a push takes any number of mutations",
    server,
    ["mutations.length > 100", "mutations.length > Infinity"],
  ],
  // 4. Every mutation ends
  [
    "a push that failed is not tried again",
    sync,
    [
      "    this.#timers.retry = setTimeout(\n      () => void this.push(),\n      backoff(this.#pushFailures++),\n    );\n",
      "",
    ],
  ],
  // 5. The same page
  [
    "pushes are not announced",
    server,
    ["      await tx.notify(CHANNEL, `${board} ${version}`);\n", ""],
  ],
  [
    "a pull leaves out deletions",
    server,
    [".filter((row: any) => row.data === null)", ".filter(() => false)"],
  ],
  [
    "a client away longer than deletions are kept does not start over",
    server,
    [
      "const reset = version < Number(found?.forgotten ?? 0) || version > current;",
      "const reset = version > current;",
    ],
  ],
  [
    "a copy from a version the board never had does not start over",
    server,
    [
      "const reset = version < Number(found?.forgotten ?? 0) || version > current;",
      "const reset = version < Number(found?.forgotten ?? 0);",
    ],
  ],
  [
    "the event stream is not opened again",
    sync,
    [
      "for (let failures = 0; !this.#closed; failures++) {",
      "for (let failures = 0; failures === 0 && !this.#closed; failures++) {",
    ],
  ],
  // 6. It opens without a network
  [
    "a navigation is answered from the network",
    worker,
    [
      "caches.match(PAGE).then((page) => page ?? fetch(event.request))",
      "fetch(event.request)",
    ],
  ],
  [
    "the files the page names are not kept",
    worker,
    ["    await cache.put(file, response);\n", ""],
  ],
  // 7. The server decides
  [
    "a rejection reaches every client",
    server,
    [
      "where board = ${board} and client = ${client} and mutation_id > ${lastMutationId}",
      "where board = ${board} and mutation_id > ${lastMutationId}",
    ],
  ],
  [
    "rejections are not kept",
    server,
    [
      "if (rejected.length > 0) await tx`insert into rejections ${tx(rejected)}`;",
      "",
    ],
  ],
  [
    "the author of a rejected edit is not told",
    sync,
    ["this.#options.onRejected?.(mutation, reason);", "{}"],
  ],
  [
    "a mutation that is not known runs what the prototype has",
    mutators,
    [
      "Object.hasOwn(mutators, name) ? mutators[name] : undefined",
      "mutators[name]",
    ],
  ],
  [
    "a rejected mutation keeps what it changed before",
    mutators,
    ["    board.changes = before;\n", ""],
  ],
  [
    "titles have no limit",
    mutators,
    ['text(value, "title", 1, 200)', 'text(value, "title", 1, Infinity)'],
  ],
  [
    "the board is never full",
    mutators,
    ["if (board.size >= FULL)", "if (false)"],
  ],
  [
    "an id of any form is accepted",
    mutators,
    ["!new RegExp(`^${prefix}[0-9a-f]{32}$`).test(id)", "false"],
  ],
  [
    "a card moves into a column that does not exist",
    mutators,
    [
      'const [column] = find(board, "column", args.column);\n    const others',
      "const column = args.column as string;\n    const others",
    ],
  ],
  [
    "a deleted column leaves its cards",
    mutators,
    [
      "if (data.column === id) board.delete(card);",
      "if (false) board.delete(card);",
    ],
  ],
  [
    "a new title undoes someone else's description",
    mutators,
    [
      "args.description === undefined\n          ? card.description",
      'args.description === undefined\n          ? ""',
    ],
  ],
  [
    "a card's dialog sends what the person did not change",
    app,
    [
      "return value === form.get(`${name}:at`) ? undefined : value;",
      "return value;",
    ],
  ],
  // 8. Tabs agree
  [
    "other tabs are not told of an edit",
    sync,
    [
      "      this.#channel.postMessage(this.#options.board);\n      void this.push();",
      "      void this.push();",
    ],
  ],
  // 9. Only the link opens a board
  [
    "a board that does not exist is not found",
    server,
    [
      "    const current = Number(found?.version ?? 0);",
      '    if (!found) throw new Problem(404, "no such board");\n    const current = Number(found?.version ?? 0);',
    ],
  ],
  [
    "board ids are not checked",
    main,
    ["const BOARD = /^b_[0-9a-f]{32}$/;", "const BOARD = /^b_/;"],
  ],
  // Positions
  [
    "a key at the end does not grow when it must",
    mutators,
    [
      "return i === -1 ? `${a}1` : a.slice(0, i) + step(a[i]!, 1);",
      "return i === -1 ? a : a.slice(0, i) + step(a[i]!, 1);",
    ],
  ],
  [
    "equal keys do not sort by id",
    mutators,
    [
      "compare(x.position, y.position) || compare(a, b)",
      "compare(x.position, y.position)",
    ],
  ],
  [
    "a row whose neighbour is gone goes first",
    mutators,
    [
      "if (i === -1) return between(rows.at(-1)?.[1].position ?? null, null);",
      "if (i === -1) return between(null, rows[0]?.[1].position ?? null);",
    ],
  ],
  // The board
  [
    "focus stays behind when a row moves",
    app,
    [
      "    refocus = undefined;\n    element.focus();",
      "    refocus = undefined;",
    ],
  ],
  // Limits
  [
    "a body has no size limit",
    main,
    ["const LIMIT = 256 * 1024;", "const LIMIT = Infinity;"],
  ],
];

const only = process.argv[2] ?? "";
let caught = 0;
let expected = 0;
for (const [name, file, ...swaps] of mutations) {
  const original = await Bun.file(join(project, file)).text();
  let mutated = original;
  let found = true;
  for (const [find, to] of swaps) {
    // Exactly once: a second place would be broken too, or instead
    found &&= mutated.split(find).length === 2;
    mutated = mutated.replace(find, () => to);
  }
  if (!found) {
    expected++; // reported whatever the filter says: it means this script is out of date
    console.log(
      `not found  ${name}: the text to replace is not once in ${file}`,
    );
    continue;
  }
  if (!name.includes(only)) continue;
  expected++;
  await Bun.write(join(copy, file), mutated);
  // The first test that fails is enough, and waiting for the others takes minutes
  const run = Bun.spawnSync(["bun", "test", "--bail", ...tests[file]!], {
    cwd: copy,
    env: { ...process.env, TMPDIR: temporary },
    stdout: "pipe",
    stderr: "pipe",
  });
  // A run that stops at its first failure skips the hooks that stop Chrome and the servers
  Bun.spawnSync(["pkill", "-9", "-f", copy]);
  await Bun.write(join(copy, file), original);
  const output = run.stdout.toString() + run.stderr.toString();
  const failed = [...output.matchAll(/^\(fail\) (.+?)(?: \[[\d.]+m?s\])?$/gm)];
  if (failed.length > 0) caught++;
  console.log(`${failed.length > 0 ? "caught   " : "SURVIVED "}  ${name}`);
  for (const [, test] of failed) console.log(`             ↳ ${test}`);
  // No failed test and no passed one: the tests did not run at all
  if (failed.length === 0 && !/\d+ pass/.test(output))
    console.log(output.slice(-600));
}
rmSync(copy, { recursive: true, force: true });

console.log(`\n${caught} of ${expected} broken promises caught`);
if (caught < expected) process.exitCode = 1;
