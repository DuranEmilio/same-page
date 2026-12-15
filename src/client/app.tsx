// The app: the boards opened on this device, and one board.
import {
  type DragEvent,
  type ReactNode,
  useEffect,
  useId,
  useReducer,
  useRef,
  useState,
} from "react";
import { createRoot } from "react-dom/client";
import type { Args, Board } from "../mutators.ts";
import { opened, store } from "./idb.ts";
import { Sync } from "./sync.ts";

void navigator.serviceWorker?.register("/sw.js");

const newId = (prefix: string) =>
  prefix + crypto.randomUUID().replaceAll("-", "");
const BOARD = /^\/(b_[0-9a-f]{32})$/;

let persisting = false;
/** The first edit asks the browser to keep this site's storage when space runs short. */
function persist() {
  if (persisting) return;
  persisting = true;
  void navigator.storage?.persist?.();
}

const WHAT: Record<string, string> = {
  renameBoard: "rename of the board",
  createColumn: "new column",
  renameColumn: "rename of",
  moveColumn: "move of",
  deleteColumn: "deletion of",
  createCard: "new card",
  editCard: "edit of",
  moveCard: "move of",
  deleteCard: "deletion of",
};

/** "Your move of 'Fix login' was not applied: the card was deleted." */
function notice(
  view: Board | undefined,
  name: string,
  args: Args,
  reason: string,
) {
  const row = typeof args.id === "string" ? view?.get(args.id) : undefined;
  const title = name.startsWith("create")
    ? (args.title as string)
    : row && "title" in row
      ? row.title
      : undefined;
  return `Your ${WHAT[name] ?? "edit"}${title ? ` '${title}'` : ""} was not applied: ${reason}.`;
}

const count = (n: number, thing: string) =>
  `${n} ${thing}${n === 1 ? "" : "s"}`;

function status(sync: Sync) {
  const waiting = `${count(sync.pending, "edit")} waiting`;
  if (!sync.online) return sync.pending ? `Offline · ${waiting}` : "Offline";
  return sync.pending ? "Saving…" : "Synced";
}

function App() {
  const [path, setPath] = useState(location.pathname);
  useEffect(() => {
    const moved = () => setPath(location.pathname);
    addEventListener("popstate", moved);
    return () => removeEventListener("popstate", moved);
  }, []);
  const go = (to: string) => {
    history.pushState(null, "", to);
    setPath(to);
  };
  const board = BOARD.exec(path)?.[1];
  return board ? <Open key={board} board={board} go={go} /> : <Home go={go} />;
}

type Go = (to: string) => void;

function Link({ to, go, children }: { to: string; go: Go; children: string }) {
  return (
    <a
      href={to}
      onClick={(event) => {
        event.preventDefault();
        go(to);
      }}
    >
      {children}
    </a>
  );
}

function Home({ go }: { go: Go }) {
  const [boards, setBoards] = useState<{ board: string; title: string }[]>([]);
  useEffect(() => {
    opened().then(setBoards, console.error);
  }, []);
  return (
    <main className="home">
      <h1>same-page</h1>
      <button type="button" onClick={() => go(`/${newId("b_")}`)}>
        New board
      </button>
      {boards.length > 0 && (
        <>
          <h2>Opened on this device</h2>
          <ul>
            {boards.map(({ board, title }) => (
              <li key={board}>
                <Link to={`/${board}`} go={go}>
                  {title || "Untitled board"}
                </Link>
              </li>
            ))}
          </ul>
        </>
      )}
    </main>
  );
}

let notices = 0;

function Open({ board, go }: { board: string; go: Go }) {
  const [sync, setSync] = useState<Sync>();
  const [told, setTold] = useState<{ id: number; text: string }[]>([]);
  useEffect(() => {
    let current: Sync | undefined;
    let closed = false;
    Sync.open({
      store,
      board,
      onRejected: ({ name, args }, reason) =>
        tell(notice(current?.view, name, args, reason)),
    }).then((opened) => {
      if (closed) opened.close();
      else setSync((current = opened));
    }, console.error);
    const online = () => current?.reconnect();
    const focus = () => void current?.pull();
    addEventListener("online", online);
    addEventListener("focus", focus);
    return () => {
      closed = true;
      current?.close();
      removeEventListener("online", online);
      removeEventListener("focus", focus);
    };
  }, [board]);
  const tell = (text: string) =>
    setTold((all) => [...all, { id: ++notices, text }]);
  if (!sync) return null;
  return (
    <>
      <BoardView sync={sync} go={go} tell={tell} />
      <ul className="notices" aria-live="polite">
        {told.map(({ id, text }) => (
          <li key={id}>
            {text}
            <button
              type="button"
              aria-label="Dismiss"
              onClick={() =>
                setTold((all) => all.filter((one) => one.id !== id))
              }
            >
              ×
            </button>
          </li>
        ))}
      </ul>
    </>
  );
}

type Kind = "column" | "card";

/** What is being dragged. Only this tab's drags matter, so it needs no more than this. */
let dragging: { kind: Kind; id: string } | undefined;

/** Where a drop puts the dragged row: after the last one whose middle is before the pointer. */
function dropAfter(event: DragEvent<HTMLElement>, kind: Kind) {
  let after: string | null = null;
  for (const item of event.currentTarget.querySelectorAll<HTMLElement>(
    `[data-${kind}]`,
  )) {
    const id = item.dataset[kind]!;
    const box = item.getBoundingClientRect();
    const before =
      kind === "card"
        ? box.top + box.height / 2 < event.clientY
        : box.left + box.width / 2 < event.clientX;
    if (before && id !== dragging?.id) after = id;
  }
  return after;
}

const draggable = (kind: Kind, id: string, title: string) => ({
  draggable: true,
  onDragStart: (event: DragEvent) => {
    dragging = { kind, id };
    event.dataTransfer.effectAllowed = "move";
    // Firefox starts no drag without data
    event.dataTransfer.setData("text/plain", title);
  },
  onDragEnd: () => (dragging = undefined),
});

const dropZone = (
  kind: Kind,
  drop: (id: string, after: string | null) => void,
) => ({
  onDragOver: (event: DragEvent) => {
    if (dragging?.kind === kind) event.preventDefault();
  },
  onDrop: (event: DragEvent<HTMLElement>) => {
    if (dragging?.kind !== kind) return;
    event.preventDefault();
    drop(dragging.id, dropAfter(event, kind));
  },
});

// A move puts the row's element somewhere else, and the browser takes focus away from it
let refocus: string | undefined;
const focusAfterMove = (id: string) => (element: HTMLElement | null) => {
  if (element && refocus === id) {
    refocus = undefined;
    element.focus();
  }
};

/** The id before `id` in `list`, which is what a move's `after` says. */
const previous = (list: [string, unknown][], id: string) =>
  list[list.findIndex(([other]) => other === id) - 1]?.[0] ?? null;

function BoardView({
  sync,
  go,
  tell,
}: {
  sync: Sync;
  go: Go;
  tell: (text: string) => void;
}) {
  const [, rerender] = useReducer((n: number) => n + 1, 0);
  useEffect(() => sync.subscribe(rerender), [sync]);
  const [editing, setEditing] = useState<string>();
  const { view } = sync;
  const edit = async (name: string, args: Args) => {
    persist();
    const reason = await sync.mutate(name, args);
    if (reason) tell(notice(view, name, args, reason));
    return !reason;
  };
  const move = async (name: string, args: Args & { id: string }) => {
    // The view's render waits for a task of its own, so this is set before it runs
    if (await edit(name, args)) refocus = args.id;
  };
  const row = view.get("board");
  const title = row?.kind === "board" ? row.title : "Untitled board";
  const columns = view.list("column");
  const cards = view.list("card");
  const cardsOf = (column: string) =>
    cards.filter(([, card]) => card.column === column);
  const close = () => setEditing(undefined);
  const open = editing === undefined ? undefined : view.get(editing);
  const columnDialog = editing && open?.kind === "column" && (
    <Dialog
      title="Column"
      remove={
        cardsOf(editing).length
          ? `Delete column and its ${count(cardsOf(editing).length, "card")}`
          : "Delete column"
      }
      onClose={close}
      onRemove={() => edit("deleteColumn", { id: editing })}
      onSave={async (form) => {
        const title = changed(form, "title")?.trim();
        if (title) await edit("renameColumn", { id: editing, title });
        const after = changed(form, "place");
        if (after !== undefined)
          await move("moveColumn", { id: editing, after: after || null });
      }}
    >
      <Text label="Title" name="title" value={open.title} max={200} />
      <Place value={previous(columns, editing) ?? ""}>
        <option value="">First</option>
        {columns
          .filter(([id]) => id !== editing)
          .map(([id, column]) => (
            <option key={id} value={id}>
              After '{column.title}'
            </option>
          ))}
      </Place>
    </Dialog>
  );
  const cardDialog = editing && open?.kind === "card" && (
    <Dialog
      title="Card"
      remove="Delete card"
      onClose={close}
      onRemove={() => edit("deleteCard", { id: editing })}
      onSave={async (form) => {
        const changes: Args = {};
        const title = changed(form, "title")?.trim();
        if (title) changes.title = title;
        const description = changed(form, "description");
        if (description !== undefined) changes.description = description;
        if (Object.keys(changes).length)
          await edit("editCard", { id: editing, ...changes });
        const place = changed(form, "place");
        if (place === undefined) return;
        const [column, after] = place.split(" ");
        await move("moveCard", { id: editing, column, after: after || null });
      }}
    >
      <Text label="Title" name="title" value={open.title} max={200} />
      <Text
        label="Description"
        name="description"
        value={open.description}
        max={10_000}
        long
      />
      <Place
        value={`${open.column} ${previous(cardsOf(open.column), editing) ?? ""}`}
      >
        {columns.map(([column, { title }]) => (
          <optgroup key={column} label={title}>
            <option value={`${column} `}>First in '{title}'</option>
            {cardsOf(column)
              .filter(([id]) => id !== editing)
              .map(([id, card]) => (
                <option key={id} value={`${column} ${id}`}>
                  After '{card.title}'
                </option>
              ))}
          </optgroup>
        ))}
      </Place>
    </Dialog>
  );
  return (
    <main className="board">
      <header>
        <Link to="/" go={go}>
          same-page
        </Link>
        <h1>
          <button
            type="button"
            aria-haspopup="dialog"
            onClick={() => setEditing("board")}
          >
            {title}
          </button>
        </h1>
        <p className="status" role="status">
          {status(sync)}
        </p>
      </header>
      <div
        className="columns"
        {...dropZone("column", (id, after) => {
          if (after !== previous(columns, id))
            void move("moveColumn", { id, after });
        })}
      >
        {columns.map(([id, column]) => {
          const mine = cardsOf(id);
          return (
            <section
              key={id}
              className="column"
              aria-label={column.title}
              data-column={id}
              {...dropZone("card", (card, after) => {
                // Dropped where it already is
                const dropped = view.get(card);
                if (
                  dropped?.kind === "card" &&
                  dropped.column === id &&
                  after === previous(cardsOf(id), card)
                )
                  return;
                void move("moveCard", { id: card, column: id, after });
              })}
            >
              <h2 {...draggable("column", id, column.title)}>
                <button
                  type="button"
                  aria-haspopup="dialog"
                  ref={focusAfterMove(id)}
                  onClick={() => setEditing(id)}
                >
                  {column.title}
                </button>
              </h2>
              <ul>
                {mine.map(([card, data]) => (
                  <li
                    key={card}
                    className="card"
                    data-card={card}
                    {...draggable("card", card, data.title)}
                  >
                    <button
                      type="button"
                      aria-haspopup="dialog"
                      ref={focusAfterMove(card)}
                      onClick={() => setEditing(card)}
                    >
                      {data.title}
                    </button>
                  </li>
                ))}
              </ul>
              <Add
                label={`New card in ${column.title}`}
                button="Add card"
                // ponytail: the last card is read from what shows, so cards added faster
                // than the store writes, as a script would, go in reverse order. Choosing the
                // neighbour where the mutation runs fixes it, if anyone ever needs that
                onAdd={(title) =>
                  edit("createCard", {
                    id: newId("card_"),
                    column: id,
                    title,
                    after: mine.at(-1)?.[0] ?? null,
                  })
                }
              />
            </section>
          );
        })}
        <Add
          label="New column"
          button="Add column"
          onAdd={(title) =>
            edit("createColumn", {
              id: newId("col_"),
              title,
              after: columns.at(-1)?.[0] ?? null,
            })
          }
        />
      </div>
      {editing === "board" && (
        <Dialog
          title="Board"
          onClose={close}
          onSave={(form) => {
            const title = changed(form, "title")?.trim();
            if (title) void edit("renameBoard", { title });
          }}
        >
          <Text
            label="Title"
            name="title"
            value={row?.kind === "board" ? row.title : ""}
            max={200}
          />
        </Dialog>
      )}
      {columnDialog}
      {cardDialog}
    </main>
  );
}

/** A modal form. The browser keeps focus inside it and gives it back when it closes. */
function Dialog({
  title,
  remove,
  onSave,
  onRemove,
  onClose,
  children,
}: {
  title: string;
  remove?: string;
  onSave: (form: FormData) => void;
  onRemove?: () => void;
  onClose: () => void;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const heading = useId();
  useEffect(() => ref.current?.showModal(), []);
  return (
    <dialog ref={ref} aria-labelledby={heading} onClose={onClose}>
      <form
        method="dialog"
        onSubmit={(event) => onSave(new FormData(event.currentTarget))}
      >
        <h2 id={heading}>{title}</h2>
        {children}
        <div className="actions">
          {/* First, so that Enter in a field saves */}
          <button type="submit">Save</button>
          <button type="button" onClick={() => ref.current?.close()}>
            Cancel
          </button>
          {remove && (
            <button
              type="button"
              className="remove"
              onClick={() => {
                ref.current?.close();
                onRemove?.();
              }}
            >
              {remove}
            </button>
          )}
        </div>
      </form>
    </dialog>
  );
}

// A field keeps the value it opened with, and sends it as `name:at`: a save then sends only
// what the person changed, never a value that someone else changed meanwhile.

/** The field's value when the person changed it. */
function changed(form: FormData, name: string) {
  const value = String(form.get(name));
  return value === form.get(`${name}:at`) ? undefined : value;
}

function Text({
  label,
  name,
  value,
  max,
  long,
}: {
  label: string;
  name: string;
  value: string;
  max: number;
  long?: boolean;
}) {
  const [at] = useState(value);
  return (
    <label>
      {label}
      {long ? (
        <textarea name={name} defaultValue={at} maxLength={max} rows={6} />
      ) : (
        <input name={name} defaultValue={at} maxLength={max} required />
      )}
      <input type="hidden" name={`${name}:at`} value={at} />
    </label>
  );
}

function Place({ value, children }: { value: string; children: ReactNode }) {
  const [at] = useState(value);
  return (
    <label>
      Place
      <select name="place" defaultValue={at}>
        {children}
      </select>
      <input type="hidden" name="place:at" value={at} />
    </label>
  );
}

/** Empties its field as it sends, so what is typed next is not added to it. */
function Add({
  label,
  button,
  onAdd,
}: {
  label: string;
  button: string;
  onAdd: (title: string) => unknown;
}) {
  return (
    <form
      className="add"
      onSubmit={(event) => {
        event.preventDefault();
        const title = String(new FormData(event.currentTarget).get("title"));
        event.currentTarget.reset();
        if (title.trim()) onAdd(title.trim());
      }}
    >
      <input
        name="title"
        aria-label={label}
        placeholder={label}
        maxLength={200}
      />
      <button type="submit">{button}</button>
    </form>
  );
}

createRoot(document.getElementById("root")!).render(<App />);
