// The board in memory and the mutations that change it. The browser and the server run this
// same file, so it imports nothing from either, and a mutation gives the same result
// wherever and however many times it runs: no clock, no random values, nothing outside the
// board and the arguments.

export type Title = { kind: "board"; title: string };
export type Column = { kind: "column"; title: string; position: string };
export type Card = {
  kind: "card";
  column: string;
  title: string;
  description: string;
  position: string;
};
export type Data = Title | Column | Card;
type Placed = Column | Card;
type Of<K extends Placed["kind"]> = Extract<Placed, { kind: K }>;

export type Args = Record<string, unknown>;
export type Mutator = (board: Board, args: Args) => void;
export type Mutators = Record<string, Mutator>;

/** Why a mutation was not applied. Its message reaches the person who made it. */
export class Rejected extends Error {}

const FULL = 2000;

/** A copy of a board's rows, and what the mutations run on it changed. */
export class Board {
  /** The rows the mutations changed: their new data, or `null` once deleted. */
  changes = new Map<string, Data | null>();
  readonly #rows: ReadonlyMap<string, Data>;

  /** `rows` is read, never changed. */
  constructor(rows: ReadonlyMap<string, Data> = new Map()) {
    this.#rows = rows;
  }

  get(id: string): Data | undefined {
    const changed = this.changes.get(id);
    return changed === undefined ? this.#rows.get(id) : (changed ?? undefined);
  }

  put(id: string, data: Data) {
    this.changes.set(id, data);
  }

  delete(id: string) {
    this.changes.set(id, null);
  }

  /** The columns or the cards, in order: by position, and by id when two are equal. */
  list<K extends Placed["kind"]>(kind: K): [string, Of<K>][] {
    const found: [string, Of<K>][] = [];
    for (const id of this.#ids()) {
      const data = this.get(id);
      if (data?.kind === kind) found.push([id, data as Of<K>]);
    }
    return found.sort(
      ([a, x], [b, y]) => compare(x.position, y.position) || compare(a, b),
    );
  }

  get size() {
    let size = 0;
    for (const id of this.#ids()) if (this.get(id)) size++;
    return size;
  }

  *#ids() {
    yield* this.#rows.keys();
    for (const id of this.changes.keys()) if (!this.#rows.has(id)) yield id;
  }
}

/**
 * Runs one mutation on the board. Returns why it was rejected, or nothing when it was
 * applied. A rejected mutation leaves the board as it was before it.
 */
export function run(
  board: Board,
  mutators: Mutators,
  name: string,
  args: unknown,
): string | undefined {
  const before = new Map(board.changes);
  try {
    // Own properties only: "toString" or "constructor" must not reach Object.prototype
    const mutator = Object.hasOwn(mutators, name) ? mutators[name] : undefined;
    if (!mutator) throw new Rejected("the mutation is not known");
    if (typeof args !== "object" || args === null || Array.isArray(args)) {
      throw new Rejected("the arguments are not valid");
    }
    mutator(board, args as Args);
  } catch (error) {
    board.changes = before;
    if (error instanceof Rejected) return error.message;
    console.error(`${name} failed:`, error);
    return "server error";
  }
}

export const mutators = {
  renameBoard(board, args) {
    board.put("board", { kind: "board", title: title(args.title) });
  },

  createColumn(board, args) {
    const id = newId(board, args.id, "col_");
    const name = title(args.title);
    full(board);
    const position = place(board.list("column"), after(args.after));
    board.put(id, { kind: "column", title: name, position });
  },

  renameColumn(board, args) {
    const [id, column] = find(board, "column", args.id);
    board.put(id, { ...column, title: title(args.title) });
  },

  moveColumn(board, args) {
    const [id, column] = find(board, "column", args.id);
    const others = board.list("column").filter(([other]) => other !== id);
    board.put(id, { ...column, position: place(others, after(args.after)) });
  },

  deleteColumn(board, { id }) {
    if (typeof id !== "string" || board.get(id)?.kind !== "column") return;
    for (const [card, data] of board.list("card")) {
      if (data.column === id) board.delete(card);
    }
    board.delete(id);
  },

  createCard(board, args) {
    const [column] = find(board, "column", args.column);
    const id = newId(board, args.id, "card_");
    const name = title(args.title);
    full(board);
    const position = place(cardsOf(board, column), after(args.after));
    board.put(id, {
      kind: "card",
      column,
      title: name,
      description: "",
      position,
    });
  },

  editCard(board, args) {
    const [id, card] = find(board, "card", args.id);
    if (args.title === undefined && args.description === undefined) {
      throw new Rejected("the arguments are not valid");
    }
    board.put(id, {
      ...card,
      title: args.title === undefined ? card.title : title(args.title),
      description:
        args.description === undefined
          ? card.description
          : text(args.description, "description", 0, 10_000),
    });
  },

  moveCard(board, args) {
    const [id, card] = find(board, "card", args.id);
    const [column] = find(board, "column", args.column);
    const others = cardsOf(board, column).filter(([other]) => other !== id);
    board.put(id, {
      ...card,
      column,
      position: place(others, after(args.after)),
    });
  },

  deleteCard(board, { id }) {
    if (typeof id === "string" && board.get(id)?.kind === "card")
      board.delete(id);
  },
} satisfies Mutators;

function find<K extends Placed["kind"]>(
  board: Board,
  kind: K,
  id: unknown,
): [string, Of<K>] {
  const data = typeof id === "string" ? board.get(id) : undefined;
  if (data?.kind !== kind) throw new Rejected(`the ${kind} was deleted`);
  return [id as string, data as Of<K>];
}

function newId(board: Board, id: unknown, prefix: "col_" | "card_") {
  if (
    typeof id !== "string" ||
    !new RegExp(`^${prefix}[0-9a-f]{32}$`).test(id)
  ) {
    throw new Rejected("the id is not valid");
  }
  if (board.get(id)) throw new Rejected("the id exists");
  return id;
}

/** Counts characters, not UTF-16 units, so an emoji is one. */
function text(value: unknown, what: string, min: number, max: number) {
  const length = typeof value === "string" ? [...value].length : -1;
  if (length < min || length > max)
    throw new Rejected(`the ${what} is not valid`);
  return value as string;
}

const title = (value: unknown) => text(value, "title", 1, 200);

function after(value: unknown) {
  if (value === null || typeof value === "string") return value;
  throw new Rejected("the arguments are not valid");
}

function full(board: Board) {
  if (board.size >= FULL) throw new Rejected("the board is full");
}

const cardsOf = (board: Board, column: string) =>
  board.list("card").filter(([, card]) => card.column === column);

/**
 * The position of a row put after `after` (`null`: first) among `rows`, which are in order
 * and do not include it. When `after` is not among them, the row goes last.
 */
function place(rows: [string, Placed][], after: string | null) {
  if (after === null) return between(null, rows[0]?.[1].position ?? null);
  const i = rows.findIndex(([id]) => id === after);
  if (i === -1) return between(rows.at(-1)?.[1].position ?? null, null);
  const previous = rows[i]![1].position;
  // Rows with an equal position sort by id: the new one goes past all of them
  const next = rows.slice(i + 1).find(([, row]) => row.position > previous);
  return between(previous, next?.[1].position ?? null);
}

const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

// In the order of their character codes, so `<` on two keys compares them as numbers
const DIGITS = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

/**
 * A position key that sorts strictly between `a` and `b`, where `null` is the start or the
 * end. A key is the digits of a fraction in base 62 that never ends in "0", so there is
 * always room before it.
 */
export function between(a: string | null, b: string | null): string {
  // At the ends, the first digit that can move one step does, and the rest is dropped: a
  // list filled from one end gains a character every 61 rows instead of every 6
  if (a !== null && b === null) {
    const i = [...a].findIndex((digit) => digit !== "z");
    return i === -1 ? `${a}1` : a.slice(0, i) + step(a[i]!, 1);
  }
  if (a === null && b !== null) {
    const i = [...b].findIndex((digit) => digit > "1");
    return i === -1 ? `${b.slice(0, -1)}0z` : b.slice(0, i) + step(b[i]!, -1);
  }
  return midpoint(a ?? "", b);
}

const step = (digit: string, by: number) => DIGITS[DIGITS.indexOf(digit) + by]!;

// ponytail: keys between two neighbours grow a character every 6 or so insertions at the
// same place, and are never shortened. Rebalancing a column's keys replaces it if they grow.
function midpoint(a: string, b: string | null): string {
  if (b !== null) {
    if (a >= b) throw new Error(`no key between ${a} and ${b}`);
    let n = 0;
    while ((a[n] ?? "0") === b[n]) n++;
    if (n > 0) return b.slice(0, n) + midpoint(a.slice(n), b.slice(n));
  }
  const low = a ? DIGITS.indexOf(a[0]!) : 0;
  const high = b === null ? DIGITS.length : DIGITS.indexOf(b[0]!);
  if (high - low > 1) return DIGITS[Math.round((low + high) / 2)]!;
  if (b !== null && b.length > 1) return b[0]!;
  return DIGITS[low]! + midpoint(a.slice(1), null);
}
