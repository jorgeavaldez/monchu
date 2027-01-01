/**
 * The editor: Enter sends (adds a line on a touch screen), Shift-Enter adds a line, Esc stops a running front (or closes
 * the typeahead, or leaves a queued message's edit); the key bar under it taps the same and toggles steer and expand.
 * No key here is one a browser or the system binds. Typeahead lists the terminal's commands with their help, then skills
 * as `/skill:<name>`, from the same command table, and after a command, what its first argument can be. A pick (`choice`) opens in the same place: the editor's box filters
 * it while the draft waits, so the box never moves and a touch keyboard stays up.
 */
import { useComputed, useSignal } from "@preact/signals";
import type { JSX } from "preact";
import { useEffect, useLayoutEffect, useRef } from "preact/hooks";
import type { Client } from "../api/client.ts";
import { addFiles, AttachButton, AttachmentTray, PasteButton } from "./attachments.tsx";
import { run, runWebCommand, slashCommands } from "./commands.ts";
import { argumentRows } from "./completions.ts";
import { Key, Keys } from "./keys.tsx";
import { matching, Menu, type MenuItem } from "./menu.tsx";
import {
  attachFile,
  choice,
  client,
  connection,
  draft,
  linkError,
  pageHint,
  editing,
  escapeLeaves,
  focusOnMount,
  forgetRetry,
  mode,
  notice,
  roots,
  sheet,
  filterSheet,
  updateSheet,
  setDraft,
  setMenuOpen,
  takeCommandLine,
  workers,
  type Sheet,
  type SheetKind,
} from "./state.ts";
import { openAsks } from "./transcript.tsx";
import { DraftsActions, DraftsSheet, DRAFTS } from "./drafts.tsx";
import { GoalsBar, GoalsSheet, GOALS } from "./goals.tsx";
import { JobsActions, JobsBar, JobsSheet, JOBS } from "./jobs.tsx";
import { PinsActions, PinsBar, PinsSheet, PINS } from "./pins.tsx";
import { RootsActions, RootsBar, RootsSheet, ROOTS } from "./roots.tsx";
import { WorkersActions, WorkersBar, WorkersSheet, WORKERS } from "./workers.tsx";
import { filterKey, SheetBack, type SheetSpec } from "./sheet.tsx";
import { feedRows } from "./feed.ts";

const SIZES_ITSELF = CSS.supports("field-sizing", "content");

/**
 * What completes `text`, matched as every menu matches, the exact one first: a command's name while it is typed, then
 * its first argument. Before the page connects only this page's commands complete.
 */
function suggestions(text: string, core: Client | undefined): { items: MenuItem[]; query: string } {
  if (!text.startsWith("/")) return { items: [], query: "" };
  const argument = argumentRows(text, {
    workers: workers.value.map((worker) => worker.name),
    roots: roots.value.filter((each) => !each.archived).map(({ id, label }) => ({ id, label })),
    asks: core === undefined ? [] : openAsks(),
    messages: /^\/pin \S*$/.test(text)
      ? feedRows()
          .toReversed()
          .slice(0, 40)
          .map(({ code, who, text: body }) => ({ code, who, text: body.replace(/\s+/g, " ") }))
      : [],
  });
  if (argument !== undefined) {
    const items = matching(argument.items, argument.query)
      .toSorted((x, y) => Number(y.id.trim() === text.trim()) - Number(x.id.trim() === text.trim()))
      .slice(0, 12);
    return { items, query: argument.query };
  }
  if (/\s/.test(text)) return { items: [], query: "" };
  const items = matching(slashCommands(core), text.slice(1))
    .toSorted((x, y) => Number(y.label === text) - Number(x.label === text))
    .slice(0, 12);
  return { items, query: text.slice(1) };
}

type Part = (props: { open: Sheet }) => JSX.Element | null;

/**
 * Each kind of sheet: its rows, its keys, the actions on its selection right of the box, and its view bar under the
 * box, in the key bar's place; a kind without a bar leaves that place empty.
 */
const SHEETS: Record<SheetKind, { View: Part; spec: SheetSpec; Actions?: Part; Bar?: Part }> = {
  roots: { View: RootsSheet, spec: ROOTS, Actions: RootsActions, Bar: RootsBar },
  workers: { View: WorkersSheet, spec: WORKERS, Actions: WorkersActions, Bar: WorkersBar },
  pins: { View: PinsSheet, spec: PINS, Actions: PinsActions, Bar: PinsBar },
  goals: { View: GoalsSheet, spec: GOALS, Bar: GoalsBar },
  jobs: { View: JobsSheet, spec: JOBS, Actions: JobsActions, Bar: JobsBar },
  drafts: { View: DraftsSheet, spec: DRAFTS, Actions: DraftsActions },
};

export function Editor() {
  const selected = useSignal(0);
  const closed = useSignal(false);
  const area = useRef<HTMLTextAreaElement>(null);
  const picking = choice.value;
  // A menu over the editor gives way to a pick or question it opened, such as a rename.
  const sheetOpen = picking === undefined ? sheet.value : undefined;
  const kind = sheetOpen === undefined ? undefined : SHEETS[sheetOpen.kind];
  // A pick's filter and whether its alternate (Shift+Enter) is on; both start afresh with each pick.
  const query = useSignal("");
  const second = useSignal(false);
  useEffect(() => {
    query.value = picking?.query ?? "";
    second.value = false;
    selected.value = 0;
    // On a desktop typing filters at once; a touch screen keeps its keyboard as it was.
    if (picking !== undefined && !matchMedia("(pointer: coarse)").matches) area.current?.focus();
  }, [picking]);
  // Typing (or a draft kept over a reload) can come before the page connects: then only this page's commands complete.
  const list = useComputed(() =>
    closed.value
      ? { items: [], query: "" }
      : suggestions(draft.value, connection.value === "connecting" ? undefined : client()),
  );
  // On load, and back from a question asked from the prompt, typing goes to the editor again.
  useEffect(() => {
    if (focusOnMount()) area.current?.focus();
  }, []);
  // The box grows with its text up to the stylesheet's max-height, then scrolls: by itself where the browser sizes a
  // field to its content, else measured here, which lays the page out again on every keystroke. The editor holds its
  // height while the box is measured, so the transcript above never shrinks and grows back (Firefox moves its scroll).
  useLayoutEffect(() => {
    const element = area.current;
    const box = element?.parentElement ?? null;
    if (element === null || box === null || SIZES_ITSELF) return;
    box.style.height = `${box.offsetHeight}px`;
    element.style.height = "auto";
    element.style.height = `${element.scrollHeight + element.offsetHeight - element.clientHeight}px`;
    box.style.height = "";
  }, [draft.value, query.value, picking]);

  const attach = (files: Iterable<File>) => addFiles(files, attachFile);
  const send = () => {
    const text = draft.value;
    closed.value = false;
    if (editing.value !== undefined) return void run("edit.save", text);
    // A slash command begun from the page runs and gives back the draft it set aside, and focus to where it was.
    const line = takeCommandLine();
    if (line !== undefined && !line.fromPrompt) area.current?.blur();
    const rest = line?.draft ?? "";
    if (runWebCommand(text)) {
      setDraft(rest);
      return;
    }
    setDraft(rest);
    run("send", text);
  };
  // Pasted text goes in at the caret, as a paste would put it.
  const insert = (text: string) => {
    const element = area.current;
    const value = picking === undefined ? draft.value : query.value;
    const start = element?.selectionStart ?? value.length;
    const end = element?.selectionEnd ?? value.length;
    const next = value.slice(0, start) + text + value.slice(end);
    if (picking !== undefined) query.value = next;
    else {
      forgetRetry();
      setDraft(next);
    }
    requestAnimationFrame(() =>
      element?.setSelectionRange(start + text.length, start + text.length),
    );
  };
  // Pasted images and files attach wherever the page has focus (the editor, or the page in a key plugin's normal mode);
  // text pastes as usual. The secret form is the one place a paste stays its own.
  useEffect(() => {
    const paste = (event: ClipboardEvent) => {
      if (event.target instanceof Element && event.target.closest(".secretForm") !== null) return;
      const files = [...(event.clipboardData?.files ?? [])];
      if (files.length === 0) return;
      event.preventDefault();
      attach(files);
    };
    document.addEventListener("paste", paste);
    return () => document.removeEventListener("paste", paste);
  }, []);
  const accept = (item: MenuItem) => {
    // A row's id is the whole text it completes to.
    setDraft(`${item.id}${item.usage ? " " : ""}`);
    selected.value = 0;
    area.current?.focus();
  };
  const items =
    picking === undefined
      ? list.value.items
      : (picking.rows?.(query.value) ?? matching(picking.options, query.value));
  const menu = (picking === undefined && items.length > 0) || sheetOpen !== undefined;
  useEffect(() => {
    setMenuOpen(menu);
  }, [menu]);
  useEffect(() => {
    if (sheetOpen !== undefined && !sheetOpen.normal && !matchMedia("(pointer: coarse)").matches)
      area.current?.focus();
  }, [sheetOpen?.normal, sheetOpen !== undefined]);
  const take = (item: MenuItem | undefined, alternate = second.value) => {
    if (picking === undefined) {
      if (item !== undefined) accept(item);
    } else if (item !== undefined) picking.choose(item.id, alternate);
  };

  return (
    // A landmark, so the editor, its key bar and any menu over it are a named region of the page.
    <section
      class="editor"
      aria-label="editor"
      onDragOver={(event) => {
        if (event.dataTransfer?.types.includes("Files")) event.preventDefault();
      }}
      onDrop={(event) => {
        const files = [...(event.dataTransfer?.files ?? [])];
        if (files.length === 0) return;
        event.preventDefault();
        attach(files);
      }}
    >
      {sheetOpen !== undefined && kind !== undefined ? (
        <kind.View open={sheetOpen} />
      ) : picking !== undefined ? (
        <Menu
          label={picking.title}
          class={`pick ${picking.class ?? ""}`}
          items={items}
          query={query.value}
          selected={selected.value}
          empty={picking.empty ?? "nothing matches"}
          marks={picking.marks}
          onTake={(item) => take(item)}
        />
      ) : items.length > 0 ? (
        <Menu
          label="commands"
          items={items}
          query={list.value.query}
          selected={selected.value}
          onTake={accept}
        />
      ) : null}
      {pageHint.value === undefined ? null : (
        <div class="pagehint" role="status">
          {pageHint.value}
        </div>
      )}
      <AttachmentTray />
      {/* One line, so the box keeps its element when a menu adds its back and primary cells around it. */}
      <div class={`line${menu || picking !== undefined ? " under" : ""}`}>
        {sheetOpen !== undefined ? (
          <SheetBack />
        ) : picking !== undefined ? (
          <Key class="icon" label="cancel" title="cancel (Esc)" onPress={() => picking.cancel()}>
            ✕
          </Key>
        ) : null}
        <textarea
          ref={area}
          class={
            sheetOpen !== undefined
              ? `sheetFilter${sheetOpen.normal ? " normal" : ""}`
              : mode.value === "steer" && picking === undefined
                ? "steer"
                : ""
          }
          rows={1}
          value={
            sheetOpen !== undefined
              ? sheetOpen.query
              : picking === undefined
                ? draft.value
                : query.value
          }
          aria-label={
            sheetOpen !== undefined
              ? `filter: ${sheetOpen.kind}`
              : picking === undefined
                ? "message"
                : `filter: ${picking.title}`
          }
          onFocus={() => {
            if (sheetOpen?.normal === true) updateSheet({ normal: false, chord: undefined });
          }}
          placeholder={
            sheetOpen !== undefined
              ? sheetOpen.kind
              : picking !== undefined
                ? // The box says what a pick will do once its toggle is on.
                  ((second.value ? picking.alternate : undefined) ?? picking.title)
                : linkError.value !== undefined
                  ? `not connected · ${linkError.value}`
                  : connection.value === "gone"
                    ? "not connected · reloading once Monchu answers"
                    : connection.value !== "live" && connection.value !== "connecting"
                      ? "not connected · reconnecting"
                      : editing.value === undefined
                        ? "message"
                        : "queued message"
          }
          autofocus
          onBlur={() => {
            // Leaving for elsewhere on the page ends a slash command begun from it; leaving the window doesn't.
            if (document.hasFocus()) takeCommandLine();
          }}
          onInput={(event) => {
            if (sheetOpen !== undefined) return filterSheet(event.currentTarget.value);
            if (picking !== undefined) {
              query.value = event.currentTarget.value;
              selected.value = 0;
              return;
            }
            forgetRetry();
            setDraft(event.currentTarget.value);
            selected.value = 0;
            closed.value = false;
          }}
          onKeyDown={(event) => {
            // Keys while an input method composes are its own (Esc there cancels the composition, not the run).
            if (event.isComposing || event.keyCode === 229) return;
            if (sheetOpen !== undefined) {
              if (kind !== undefined && filterKey(event, kind.spec)) event.preventDefault();
              return;
            }
            if (items.length > 0 && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
              event.preventDefault();
              selected.value =
                (selected.value + (event.key === "ArrowDown" ? 1 : items.length - 1)) %
                items.length;
              return;
            }
            if (picking !== undefined) {
              const item = items[selected.value];
              if (event.key === "Escape") {
                event.preventDefault();
                picking.cancel();
              } else if (event.key === "Enter" && event.shiftKey && !event.isComposing) {
                event.preventDefault();
                if (picking.alternate !== undefined) take(item, true);
              } else if (
                event.key === "Tab" ||
                (event.key === "Enter" && !event.shiftKey && !event.isComposing)
              ) {
                event.preventDefault();
                take(item);
              }
              return;
            }
            if (items.length > 0 && event.key === "Tab") {
              event.preventDefault();
              const item = items[selected.value];
              if (item !== undefined) accept(item);
              return;
            }
            if (event.key === "Escape") {
              event.preventDefault();
              const line = takeCommandLine();
              if (line !== undefined) {
                setDraft(line.draft);
                if (!line.fromPrompt) event.currentTarget.blur();
              } else if (items.length > 0) closed.value = true;
              else if (editing.value !== undefined) run("edit.leave");
              else if (escapeLeaves.value) event.currentTarget.blur();
              else run("stop");
              return;
            }
            if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
              const item = items[selected.value];
              // A touch keyboard has no Shift: its Enter adds a line, and the key bar sends.
              if (item === undefined && matchMedia("(pointer: coarse)").matches) return;
              event.preventDefault();
              // A half-typed command takes the suggestion; an exact one, or one with arguments, is sent as typed.
              if (item !== undefined && item.id !== draft.value.trim()) accept(item);
              else send();
            }
          }}
        />
        {sheetOpen !== undefined && kind?.Actions !== undefined ? (
          <kind.Actions open={sheetOpen} />
        ) : null}
        {picking !== undefined && sheetOpen === undefined ? (
          <>
            {picking.alternate === undefined ? null : (
              <Key
                class="icon"
                label={picking.alternate}
                title={`${picking.alternate} with the pick · tap to switch (Shift+Enter takes a row with it)`}
                pressed={second.value}
                onPress={() => (second.value = !second.value)}
              >
                ⌂
              </Key>
            )}
            <Key
              class="icon"
              label="choose"
              title="choose (Enter)"
              onPress={() => take(items[selected.value])}
            >
              ✓
            </Key>
          </>
        ) : null}
      </div>
      {sheetOpen !== undefined && kind?.Bar !== undefined ? (
        <kind.Bar open={sheetOpen} />
      ) : sheetOpen !== undefined || picking !== undefined ? (
        // Nothing to show under a pick or the drafts, but the key bar's place stays, so the box never moves.
        <div class="keys spacer" aria-hidden="true" />
      ) : (
        <Keys send={send}>
          <AttachButton onFiles={attach} />
          <PasteButton
            onFiles={attach}
            onText={insert}
            onError={(message) => notice(message, "warning")}
          />
        </Keys>
      )}
    </section>
  );
}
