/**
 * The shown conversation's queue over the editor, bounded so the conversation above it always shows: the user's own
 * messages a row each, and what everyone else queued (reports, updates, job results) folded to one line that opens.
 */
import { useSignal } from "@preact/signals";
import { useMemo } from "preact/hooks";
import { systemNoticeSummary } from "../api/notices.ts";
import { presentation, queuedNotice, type QueuedItem } from "../ui/state.ts";
import { run } from "./commands.ts";
import { MODE } from "./keys.tsx";
import { Markdown } from "./markdown.tsx";
import { SendingRows, sendingAny } from "./sending.tsx";
import { editing, shown, view } from "./state.ts";

/** The cells that switch a queued item's mode and delete it. */
function Cells({ item }: { item: QueuedItem & { mode: "steer" | "followUp" } }) {
  const [now, other] = item.mode === "steer" ? ["steer", "follow-up"] : ["follow-up", "steer"];
  return (
    <>
      <button
        class="icon"
        aria-label={`${now}, make it ${other}`}
        title={`${now} · tap for ${other}`}
        onClick={() =>
          run("queue.change", item.id, {
            kind: "mode",
            mode: item.mode === "steer" ? "followUp" : "steer",
          })
        }
      >
        {MODE[item.mode]}
      </button>
      <button
        class="icon"
        aria-label="delete it"
        title={
          item.others
            ? "delete it, unanswered (Del in the terminal's queue)"
            : "delete it (Del in the terminal's queue)"
        }
        disabled={editing.value?.id === item.id}
        onClick={() => run("queue.change", item.id, { kind: "delete" })}
      >
        ✕
      </button>
    </>
  );
}

/** One of the user's queued messages: a tap opens it in the editor. */
function OwnRow({ item }: { item: QueuedItem }) {
  if (item.mode === "write") return null;
  const line = item.text.split("\n")[0] ?? "";
  return (
    <li class={`${item.mode}${editing.value?.id === item.id ? " here" : ""}`}>
      <button
        class="text"
        aria-label={`edit: ${line}`}
        disabled={editing.value !== undefined}
        onClick={() => run("queue.open", item)}
      >
        {line}
      </button>
      <Cells item={{ ...item, mode: item.mode }} />
    </li>
  );
}

/**
 * Something someone else queued: who and its first line. A tap opens its whole text, and only then its cells, so a tap
 * on a list that moves as the front takes from it never deletes a report.
 */
function OthersRow({ item }: { item: QueuedItem }) {
  const open = useSignal(false);
  const notice = useMemo(() => queuedNotice(item.text), [item.text]);
  if (item.mode === "write") return <li class="write">write · {item.text}</li>;
  const text = notice?.text ?? item.text;
  return (
    <li class={`${item.mode}${editing.value?.id === item.id ? " here" : ""}`}>
      <button
        class="text"
        aria-expanded={open.value}
        onClick={() => {
          open.value = !open.value;
        }}
      >
        {open.value ? "▾" : "▸"} {notice === undefined ? null : <b>{notice.from}</b>}
        {notice?.what === undefined ? null : ` ${notice.what}`}
        {open.value ? null : (
          <span class="out">
            {notice === undefined ? "" : " · "}
            {text.split("\n").find((line) => line.trim()) ?? ""}
          </span>
        )}
      </button>
      {open.value ? (
        <>
          {systemNoticeSummary(item.text) === undefined ? (
            <button
              title="edit it before the front reads it"
              disabled={editing.value !== undefined}
              onClick={() => run("queue.open", item)}
            >
              edit
            </button>
          ) : null}
          <Cells item={{ ...item, mode: item.mode }} />
          <div class="body">
            <Markdown text={text} />
          </div>
        </>
      ) : null}
    </li>
  );
}

/** What everyone else queued: how many and which is next, on one line however many wait. A tap lists them. */
function Others({ items, next }: { items: readonly QueuedItem[]; next: QueuedItem | undefined }) {
  const open = useSignal(false);
  return (
    <>
      <button
        class="fold"
        aria-expanded={open.value}
        title="reports, updates and job results, taken one after each answer"
        onClick={() => {
          open.value = !open.value;
        }}
      >
        {open.value ? "▾" : "▸"} {items.length} waiting
        <span class="out">
          {next?.others === true
            ? ` · next ${queuedNotice(next.text)?.from ?? next.text.split("\n")[0] ?? ""}`
            : " · after yours"}
        </span>
      </button>
      {open.value ? (
        <ul class="others" aria-label="waiting">
          {items.map((item) => (
            <OthersRow key={item.id} item={item} />
          ))}
        </ul>
      ) : null}
    </>
  );
}

export function Queue() {
  const state = view(shown.value)?.value;
  // Stopping a worker takes everything it has queued, so there only a notice's text tells it from a message.
  const queue = (state === undefined ? [] : presentation(state).queue).map((item) =>
    item.others || shown.value === undefined || queuedNotice(item.text) === undefined
      ? item
      : { ...item, others: true },
  );
  const own = queue.filter((item) => !item.others);
  const others = queue.filter((item) => item.others);
  const sending = sendingAny();
  if (queue.length === 0 && !sending) return null;
  return (
    <section class="queue" aria-label="queued">
      {own.length > 0 || sending ? (
        <ul class="own">
          {own.map((item) => (
            <OwnRow key={item.id} item={item} />
          ))}
          <SendingRows />
        </ul>
      ) : null}
      {others.length > 0 ? (
        <Others
          key={shown.value ?? ""}
          items={others}
          next={queue.find((item) => item.mode === "steer") ?? queue[0]}
        />
      ) : null}
    </section>
  );
}
