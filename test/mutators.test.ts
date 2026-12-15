// The mutations on a board in memory, with no server and no browser.
import { describe, expect, spyOn, test } from "bun:test";
import {
  type Data,
  type Mutators,
  Board,
  Rejected,
  between,
  mutators,
  run,
} from "../src/mutators.ts";

const newId = (prefix: string) =>
  prefix + crypto.randomUUID().replaceAll("-", "");

function apply(board: Board, name: string, args: unknown) {
  const reason = run(board, mutators, name, args);
  if (reason) throw new Error(`${name} was rejected: ${reason}`);
}

/** A board with one column and the cards with these titles in it, in order. */
function seeded(...titles: string[]) {
  const board = new Board();
  const column = newId("col_");
  apply(board, "createColumn", { id: column, title: "To do", after: null });
  let after: string | null = null;
  const cards = titles.map((title) => {
    const id = newId("card_");
    apply(board, "createCard", { id, column, title, after });
    after = id;
    return id;
  });
  return { board, column, cards };
}

const titles = (board: Board, column: string) =>
  board
    .list("card")
    .filter(([, card]) => card.column === column)
    .map(([, card]) => card.title);

describe("between", () => {
  const DIGITS = /^[0-9A-Za-z]*[1-9A-Za-z]$/;

  function check(a: string | null, b: string | null) {
    const key = between(a, b);
    if (
      !DIGITS.test(key) ||
      (a !== null && key <= a) ||
      (b !== null && key >= b)
    ) {
      throw new Error(`between(${a}, ${b}) gave ${key}`);
    }
    return key;
  }

  test("sorts strictly between its two neighbours", () => {
    const keys: string[] = [];
    for (let n = 0; n < 5000; n++) {
      const i = Math.floor(Math.random() * (keys.length + 1));
      keys.splice(i, 0, check(keys[i - 1] ?? null, keys[i] ?? null));
    }
    expect(keys).toEqual([...keys].sort());
  });

  test("keeps the ends short", () => {
    let last: string | null = null;
    let first: string | null = null;
    for (let n = 0; n < 2000; n++) {
      last = check(last, null);
      first = check(null, first);
    }
    expect(last!.length).toBeLessThanOrEqual(34);
    expect(first!.length).toBeLessThanOrEqual(34);
  });

  test("goes on when many go into the same place", () => {
    const a = check(null, null);
    let b = check(a, null);
    for (let n = 0; n < 2000; n++) b = check(a, b);
  });
});

describe("board", () => {
  test("equal keys sort by id", () => {
    const card = (title: string, position = "V"): Data => ({
      kind: "card",
      column: "col_x",
      title,
      description: "",
      position,
    });
    const board = new Board(
      new Map([
        ["card_b", card("b")],
        ["card_c", card("c", "U")],
        ["card_a", card("a")],
      ]),
    );
    expect(board.list("card").map(([id]) => id)).toEqual([
      "card_c",
      "card_a",
      "card_b",
    ]);
  });

  test("keeps what changed apart from the rows it was given", () => {
    const rows = new Map<string, Data>([
      ["board", { kind: "board", title: "Old" }],
    ]);
    const board = new Board(rows);
    apply(board, "renameBoard", { title: "New" });
    expect(board.get("board")).toEqual({ kind: "board", title: "New" });
    expect(rows.get("board")).toEqual({ kind: "board", title: "Old" });
    expect([...board.changes]).toEqual([
      ["board", { kind: "board", title: "New" }],
    ]);
  });
});

describe("rejections", () => {
  const { board, column, cards } = seeded("Fix login");
  const card = cards[0]!;
  const missingColumn = newId("col_");
  const missingCard = newId("card_");
  const long = "x".repeat(201);

  const cases: [string, Record<string, unknown>, string][] = [
    ["renameBoard", { title: "" }, "the title is not valid"],
    ["renameBoard", { title: long }, "the title is not valid"],
    ["renameBoard", { title: 7 }, "the title is not valid"],
    ["renameBoard", {}, "the title is not valid"],

    ["createColumn", { id: column, title: "A", after: null }, "the id exists"],
    [
      "createColumn",
      { id: card.replace("card_", "col_x"), title: "A", after: null },
      "the id is not valid",
    ],
    [
      "createColumn",
      { id: "board", title: "A", after: null },
      "the id is not valid",
    ],
    [
      "createColumn",
      { id: newId("row_"), title: "A", after: null },
      "the id is not valid",
    ],
    [
      "createColumn",
      { id: newId("card_"), title: "A", after: null },
      "the id is not valid",
    ],
    [
      "createColumn",
      { id: newId("col_").toUpperCase(), title: "A", after: null },
      "the id is not valid",
    ],
    [
      "createColumn",
      { id: newId("col_"), title: "", after: null },
      "the title is not valid",
    ],
    [
      "createColumn",
      { id: newId("col_"), title: "A", after: 3 },
      "the arguments are not valid",
    ],
    [
      "createColumn",
      { id: newId("col_"), title: "A" },
      "the arguments are not valid",
    ],

    [
      "renameColumn",
      { id: missingColumn, title: "A" },
      "the column was deleted",
    ],
    ["renameColumn", { id: card, title: "A" }, "the column was deleted"],
    ["renameColumn", { id: "board", title: "A" }, "the column was deleted"],
    ["renameColumn", { id: column, title: long }, "the title is not valid"],

    [
      "moveColumn",
      { id: missingColumn, after: null },
      "the column was deleted",
    ],
    ["moveColumn", { id: column, after: {} }, "the arguments are not valid"],

    [
      "createCard",
      { id: newId("card_"), column: missingColumn, title: "A", after: null },
      "the column was deleted",
    ],
    [
      "createCard",
      { id: newId("card_"), column: card, title: "A", after: null },
      "the column was deleted",
    ],
    [
      "createCard",
      { id: card, column, title: "A", after: null },
      "the id exists",
    ],
    [
      "createCard",
      { id: newId("col_"), column, title: "A", after: null },
      "the id is not valid",
    ],
    [
      "createCard",
      { id: newId("card_"), column, title: "", after: null },
      "the title is not valid",
    ],

    ["editCard", { id: missingCard, title: "A" }, "the card was deleted"],
    ["editCard", { id: column, title: "A" }, "the card was deleted"],
    ["editCard", { id: card, title: "" }, "the title is not valid"],
    [
      "editCard",
      { id: card, description: "x".repeat(10_001) },
      "the description is not valid",
    ],
    [
      "editCard",
      { id: card, description: null },
      "the description is not valid",
    ],
    ["editCard", { id: card }, "the arguments are not valid"],

    [
      "moveCard",
      { id: missingCard, column, after: null },
      "the card was deleted",
    ],
    [
      "moveCard",
      { id: card, column: missingColumn, after: null },
      "the column was deleted",
    ],
  ];

  for (const [name, args, reason] of cases) {
    test(`${name} ${JSON.stringify(args)}: ${reason}`, () => {
      const before = [...board.changes];
      expect(run(board, mutators, name, args)).toBe(reason);
      expect([...board.changes]).toEqual(before);
    });
  }

  test("a mutation that is not known", () => {
    for (const name of [
      "dropBoard",
      "toString",
      "constructor",
      "__proto__",
      "hasOwnProperty",
    ]) {
      expect(run(board, mutators, name, {})).toBe("the mutation is not known");
    }
  });

  test("arguments that are not an object", () => {
    for (const args of [null, 3, "x", [card]]) {
      expect(run(board, mutators, "deleteCard", args)).toBe(
        "the arguments are not valid",
      );
    }
  });

  test("deleting what is not there is not rejected and changes nothing", () => {
    const before = [...board.changes];
    for (const id of [missingCard, missingColumn, column, "board", 4]) {
      expect(run(board, mutators, "deleteCard", { id })).toBeUndefined();
    }
    for (const id of [missingColumn, card, "board", 4]) {
      expect(run(board, mutators, "deleteColumn", { id })).toBeUndefined();
    }
    expect([...board.changes]).toEqual(before);
  });

  test("the board is full at 2,000 rows", () => {
    const rows = new Map<string, Data>([
      [column, { kind: "column", title: "To do", position: "V" }],
    ]);
    const ids = Array.from({ length: 1999 }, () => newId("card_"));
    for (const id of ids) {
      rows.set(id, {
        kind: "card",
        column,
        title: "x",
        description: "",
        position: between(null, null),
      });
    }
    const full = new Board(rows);
    const card = { id: newId("card_"), column, title: "A", after: null };
    expect(run(full, mutators, "createCard", card)).toBe("the board is full");
    expect(
      run(full, mutators, "createColumn", {
        id: newId("col_"),
        title: "A",
        after: null,
      }),
    ).toBe("the board is full");
    apply(full, "deleteCard", { id: ids[0] });
    apply(full, "createCard", card);
  });

  test("a rejected mutation leaves nothing behind, and an error that is not Rejected too", () => {
    const error = spyOn(console, "error").mockImplementation(() => {});
    const throwing: Mutators = {
      ...mutators,
      halfway(board, args) {
        board.put("board", { kind: "board", title: "halfway" });
        board.delete(card);
        if (args.reason) throw new Rejected(String(args.reason));
        throw new TypeError("a bug");
      },
    };
    const before = [...board.changes];
    expect(run(board, throwing, "halfway", { reason: "no" })).toBe("no");
    expect([...board.changes]).toEqual(before);
    expect(run(board, throwing, "halfway", {})).toBe("server error");
    expect([...board.changes]).toEqual(before);
    expect(error).toHaveBeenCalledTimes(1);
    error.mockRestore();
  });
});

describe("mutations", () => {
  test("titles count characters, not UTF-16 units", () => {
    const { board, cards } = seeded("A");
    apply(board, "editCard", { id: cards[0], title: "🙂".repeat(200) });
    expect(
      run(board, mutators, "editCard", {
        id: cards[0],
        title: "🙂".repeat(201),
      }),
    ).toBe("the title is not valid");
  });

  test("a card goes after the card chosen, first with null, last when the card is not there", () => {
    const { board, column, cards } = seeded("a", "b", "c");
    apply(board, "createCard", {
      id: newId("card_"),
      column,
      title: "after a",
      after: cards[0],
    });
    apply(board, "createCard", {
      id: newId("card_"),
      column,
      title: "first",
      after: null,
    });
    apply(board, "createCard", {
      id: newId("card_"),
      column,
      title: "last",
      after: newId("card_"),
    });
    expect(titles(board, column)).toEqual([
      "first",
      "a",
      "after a",
      "b",
      "c",
      "last",
    ]);
  });

  test("two cards added after the same card end one under the other", () => {
    const { board, column, cards } = seeded("a", "b");
    apply(board, "createCard", {
      id: newId("card_"),
      column,
      title: "one",
      after: cards[0],
    });
    apply(board, "createCard", {
      id: newId("card_"),
      column,
      title: "two",
      after: cards[0],
    });
    expect(titles(board, column)).toEqual(["a", "two", "one", "b"]);
  });

  test("moveCard moves within a column and into another", () => {
    const { board, column, cards } = seeded("a", "b", "c");
    apply(board, "moveCard", { id: cards[0], column, after: cards[2] });
    expect(titles(board, column)).toEqual(["b", "c", "a"]);
    apply(board, "moveCard", { id: cards[0], column, after: null });
    expect(titles(board, column)).toEqual(["a", "b", "c"]);

    const done = newId("col_");
    apply(board, "createColumn", { id: done, title: "Done", after: column });
    apply(board, "moveCard", { id: cards[1], column: done, after: null });
    apply(board, "moveCard", { id: cards[2], column: done, after: cards[1] });
    expect(titles(board, column)).toEqual(["a"]);
    expect(titles(board, done)).toEqual(["b", "c"]);
  });

  test("columns are created, moved and renamed", () => {
    const { board, column } = seeded();
    const [b, c] = [newId("col_"), newId("col_")];
    apply(board, "createColumn", { id: b, title: "b", after: column });
    apply(board, "createColumn", { id: c, title: "c", after: column });
    apply(board, "renameColumn", { id: column, title: "a" });
    const order = () => board.list("column").map(([, data]) => data.title);
    expect(order()).toEqual(["a", "c", "b"]);
    apply(board, "moveColumn", { id: column, after: b });
    expect(order()).toEqual(["c", "b", "a"]);
    apply(board, "moveColumn", { id: column, after: null });
    expect(order()).toEqual(["a", "c", "b"]);
  });

  test("editCard changes only the fields it carries", () => {
    const { board, cards } = seeded("Fix login");
    apply(board, "editCard", { id: cards[0], description: "On Safari" });
    apply(board, "editCard", { id: cards[0], title: "Fix login on Safari" });
    expect(board.get(cards[0]!)).toMatchObject({
      title: "Fix login on Safari",
      description: "On Safari",
    });
  });

  test("deleteColumn takes its cards and nothing else", () => {
    const { board, column, cards } = seeded("a", "b");
    const other = newId("col_");
    const kept = newId("card_");
    apply(board, "createColumn", { id: other, title: "Other", after: column });
    apply(board, "createCard", {
      id: kept,
      column: other,
      title: "kept",
      after: null,
    });
    apply(board, "deleteColumn", { id: column });
    for (const id of [column, ...cards]) expect(board.get(id)).toBeUndefined();
    expect(board.list("card").map(([id]) => id)).toEqual([kept]);
    expect(board.size).toBe(2);
  });
});
