// The app: the boards opened on this device, and one board.
import { type FormEvent, useEffect, useReducer, useState } from "react";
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

function status(sync: Sync) {
  const waiting = `${sync.pending} ${sync.pending === 1 ? "edit" : "edits"} waiting`;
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

function BoardView({
  sync,
  go,
  tell,
}: {
  sync: Sync;
  go: Go;
  tell: (text: string) => void;
}) {
  const [, changed] = useReducer((n: number) => n + 1, 0);
  useEffect(() => sync.subscribe(changed), [sync]);
  const { view } = sync;
  const edit = async (name: string, args: Args) => {
    persist();
    const reason = await sync.mutate(name, args);
    if (reason) tell(notice(view, name, args, reason));
    return !reason;
  };
  const title = view.get("board");
  const columns = view.list("column");
  const cards = view.list("card");
  return (
    <main className="board">
      <header>
        <Link to="/" go={go}>
          same-page
        </Link>
        <h1>{title?.kind === "board" ? title.title : "Untitled board"}</h1>
        <p className="status" role="status">
          {status(sync)}
        </p>
      </header>
      <div className="columns">
        {columns.map(([id, column]) => {
          const mine = cards.filter(([, card]) => card.column === id);
          return (
            <section key={id} className="column" aria-label={column.title}>
              <h2>{column.title}</h2>
              <ul>
                {mine.map(([card, data]) => (
                  <li key={card} className="card">
                    {data.title}
                  </li>
                ))}
              </ul>
              <Add
                label={`New card in ${column.title}`}
                button="Add card"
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
    </main>
  );
}

function Add({
  label,
  button,
  onAdd,
}: {
  label: string;
  button: string;
  onAdd: (title: string) => Promise<boolean>;
}) {
  const [title, setTitle] = useState("");
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (title.trim() && (await onAdd(title.trim()))) setTitle("");
  };
  return (
    <form className="add" onSubmit={submit}>
      <input
        aria-label={label}
        placeholder={label}
        maxLength={200}
        value={title}
        onChange={(event) => setTitle(event.target.value)}
      />
      <button type="submit">{button}</button>
    </form>
  );
}

createRoot(document.getElementById("root")!).render(<App />);
