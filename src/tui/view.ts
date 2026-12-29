/*
 * Transcript reconciliation and viewport layout adapted from Pi's experimental/durable/tui.ts.
 * MIT License
 * Copyright (c) 2025 Mario Zechner
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
 */
import {
  AgentsPanel,
  statusText,
  type AgentRow,
  type AgentStatus,
} from "./components/agents-panel.ts";
import { AssistantMessageComponent } from "./components/assistant-message.ts";
import { Footer, shortPath, type FooterState } from "./components/footer.ts";
import { GoalsPanel, type GoalRow } from "./components/goals-panel.ts";
import { PinsPanel } from "./components/pins-panel.ts";
import { RootsPanel, type RootActions } from "./components/roots-panel.ts";
import { LinkRows } from "./components/link.ts";
import { copyText, openUrl } from "./system.ts";
import { formatKeyText } from "./components/keybinding-hints.ts";
import { ToolExecutionComponent } from "./components/tool-execution.ts";
import { UserMessageComponent } from "./components/user-message.ts";
import { WorkerMessageComponent } from "./components/worker-message.ts";
import { EntryStamp, shortIdLabel } from "./components/entry-stamp.ts";
import { getMarkdownTheme, getSelectListTheme, theme } from "./theme/theme.ts";
import type { AuthPrompt, ToolResultMessage } from "@earendil-works/pi-ai";
import { CompactionEntry, type EntryRecord, type TranscriptItem } from "@earendil-works/pi-durable";
import {
  CombinedAutocompleteProvider,
  Container,
  Editor,
  fuzzyFilter,
  getKeybindings,
  Input,
  Loader,
  Markdown,
  matchesKey,
  MouseRegion,
  ScrollView,
  SelectList,
  sliceByColumn,
  Spacer,
  Text,
  TruncatedText,
  truncateToWidth,
  TuiAltScreen,
  VStack,
  type Component,
  type Focusable,
  type SelectItem,
  type Terminal,
  type TuiMouseEvent,
  visibleWidth,
} from "@earendil-works/pi-tui";
import type { Goal, PinnedMessage, QueueChange, RootSummary } from "../api/client.ts";
import { formatBytes, messageParts } from "../api/attachments.ts";
import { shortId } from "../api/ids.ts";
import { addressable, messageOf, sentAt } from "../api/messages.ts";
import { ShortIds, stamp } from "../ui/ids.ts";
import {
  parseWorkerNotice,
  systemNoticeSummary,
  workerNotice,
  type WhenBusy,
} from "../api/notices.ts";
import { clientCommands } from "../ui/commands.ts";
import { presentation, type QueuedItem } from "../ui/state.ts";
import { contextMarker, type Loaded, type Missing } from "../ui/transcript.ts";

/**
 * What a chat notice reports: Monchu's own status, the startup header, or input delivered to a worker. A delivery says
 * `message`, never `steer`: whether it steers a run depends on the worker's state when it arrives, not when it is sent.
 */
type NoticeKind = "system" | "message" | "intro";

/**
 * A notice's styled line: a delivery has a yellow rule and label, as queued input does in the dock. Monchu's own status
 * is muted, with a warning in yellow and an error in red, as Pi shows them.
 */
function noticeLine(text: string, kind: NoticeKind): string {
  const muted = getSelectListTheme().description;
  if (kind === "intro") return introLines(text);
  if (kind !== "system") return `${theme.fg("warning", `│ ${kind}`)}${muted(` · ${text}`)}`;
  const [, level, rest] = /^(warning|error) · ([\s\S]*)$/.exec(text) ?? [];
  if (level === "warning" && rest !== undefined)
    return `${theme.fg("warning", "warning")}${muted(` · ${rest}`)}`;
  if (level === "error" && rest !== undefined)
    return `${theme.fg("error", "error")}${theme.fg("error", ` · ${rest}`)}`;
  return muted(`system · ${text}`);
}

/** Pi's startup header: the name with the version and home after it, and the keys worth knowing. */
function introLines(about: string): string {
  const muted = getSelectListTheme().description;
  const hint = (key: string, text: string) =>
    `${theme.fg("dim", formatKeyText(key))}${muted(` ${text}`)}`;
  return `${theme.bold(theme.fg("accent", "Monchu"))}${muted(` ${about}`)}\n${[
    hint("escape", "interrupt"),
    hint("ctrl+c/ctrl+d", "clear/exit"),
    hint("alt+s", "steer"),
    hint("alt+q", "queue"),
    hint("ctrl+o", "expand"),
    `${theme.fg("dim", "/agents")}${muted(" workers")}`,
  ].join(muted(" · "))}`;
}

/** The thinking level's border color, as Pi colors its editor; a model without reasoning uses `off`'s. */
function thinkingColor(level: string | undefined) {
  switch (level) {
    case "minimal":
      return "thinkingMinimal";
    case "low":
      return "thinkingLow";
    case "medium":
      return "thinkingMedium";
    case "high":
      return "thinkingHigh";
    case "xhigh":
      return "thinkingXhigh";
    case "max":
      return "thinkingMax";
    default:
      return "thinkingOff";
  }
}

/** The first line of a text, marked when more follows: dock rows show one line each. */
function firstLine(text: string): string {
  const [line = "", ...rest] = text.trim().split(/\r\n|\r|\n/);
  return rest.length ? `${line} …` : line;
}

/**
 * A queued inbox row, styled by who sent it: the user's own message has a yellow `you` rule and its text in the user's
 * color; a worker's keeps its transcript style, a purple rule and name for a reply or failure and gray for an update;
 * routing advice, a system notice and a passive write stay muted. Every input row names its mode.
 */
function queuedLine(item: QueuedItem): string {
  const muted = getSelectListTheme().description;
  if (item.mode === "write") return muted(`│ write · ${item.text}`);
  const mode = item.mode === "steer" ? "steer" : "follow-up";
  const worker = parseWorkerNotice(item.text);
  if (worker !== undefined) {
    const update = worker.status === "update";
    const kind = update ? "update" : worker.status === "completed" ? "reply" : "failed";
    return `${theme.fg(update ? "borderMuted" : "borderAccent", "│")} ${theme.fg(
      update ? "muted" : "accent",
      `${worker.name} ${kind}`,
    )}${muted(` · ${mode} · ${firstLine(worker.text)}`)}`;
  }
  const system = systemNoticeSummary(item.text);
  if (system !== undefined) return muted(`│ system · ${mode} · ${system}`);
  return `${theme.fg("warning", `│ you · ${mode}`)}${theme.fg("userMessageText", ` · ${firstLine(item.text)}`)}`;
}

/** A filterable list in the editor's place: the agent menu, and the first step of the model and thinking menus. */
class ListSelector extends Container implements Focusable {
  readonly input = new Input();
  readonly listContainer = new Container();
  list: SelectList;

  readonly items: SelectItem[];
  readonly select: (value: string) => void;
  readonly cancel: () => void;

  constructor(
    title: string,
    items: SelectItem[],
    select: (value: string) => void,
    cancel: () => void,
  ) {
    super();
    this.items = items;
    this.select = select;
    this.cancel = cancel;
    this.addChild(new Text(`${title} (Esc to cancel):`, 1, 0));
    this.addChild(this.input);
    this.addChild(this.listContainer);
    this.list = this.build(items);
  }

  get focused() {
    return this.input.focused;
  }
  set focused(value: boolean) {
    this.input.focused = value;
  }

  handleInput(data: string): void {
    const keys = getKeybindings();
    const forwarded = [
      "tui.select.up",
      "tui.select.down",
      "tui.select.confirm",
      "tui.select.cancel",
    ] as const;
    if (forwarded.some((key) => keys.matches(data, key))) {
      this.list.handleInput(data);
      return;
    }
    this.input.handleInput(data);
    this.list = this.build(
      fuzzyFilter(this.items, this.input.getValue(), (item) => `${item.label} ${item.description}`),
    );
  }

  private build(items: SelectItem[]): SelectList {
    // Every item stays visible, so the agent menu is the full list behind the dock's compact counts.
    const list = new SelectList(items, Math.max(1, this.items.length), getSelectListTheme());
    list.onSelect = (item) => this.select(item.value);
    list.onCancel = this.cancel;
    this.listContainer.clear();
    this.listContainer.addChild(list);
    return list;
  }
}

/**
 * The shown conversation's queue in the editor's place, one row per item as the dock shows it. The selection follows its
 * item while the queue changes underneath; a passive write is listed but takes no action.
 */
class QueuePanel implements Component, Focusable {
  focused = false;
  private items: readonly QueuedItem[];
  private selected: number | undefined;
  private readonly act: (item: QueuedItem, action: "edit" | "toggle" | "delete") => void;
  private readonly close: () => void;

  constructor(
    items: readonly QueuedItem[],
    act: (item: QueuedItem, action: "edit" | "toggle" | "delete") => void,
    close: () => void,
  ) {
    this.items = items;
    this.selected = items[0]?.id;
    this.act = act;
    this.close = close;
  }

  update(items: readonly QueuedItem[]): void {
    const index = this.items.findIndex((item) => item.id === this.selected);
    this.items = items;
    // When the selected item leaves the queue, select the one that took its place.
    if (!items.some((item) => item.id === this.selected))
      this.selected = items[Math.min(Math.max(0, index), items.length - 1)]?.id;
  }

  render(width: number): string[] {
    const theme = getSelectListTheme();
    const rule = theme.description("─".repeat(width));
    const rows = this.items.length
      ? this.items.map((item) =>
          truncateToWidth(
            `${item.id === this.selected ? theme.selectedText("›") : " "}${queuedLine(item)}`,
            width,
            "...",
          ),
        )
      : [theme.description("  Nothing queued")];
    return [
      rule,
      truncateToWidth(` ${theme.selectedText("Queue")}`, width, "..."),
      ...rows,
      truncateToWidth(
        theme.description(" Enter edit · Alt+S mode · Del delete · Esc"),
        width,
        "...",
      ),
      rule,
    ];
  }

  handleInput(data: string): void {
    const keys = getKeybindings();
    const index = this.items.findIndex((item) => item.id === this.selected);
    const item = this.items[index];
    if (keys.matches(data, "tui.select.up"))
      this.selected = this.items[Math.max(0, index - 1)]?.id ?? this.selected;
    else if (keys.matches(data, "tui.select.down"))
      this.selected = this.items[Math.min(this.items.length - 1, index + 1)]?.id ?? this.selected;
    else if (keys.matches(data, "tui.select.cancel") || matchesKey(data, "ctrl+c")) this.close();
    else if (item === undefined || item.mode === "write") return;
    else if (keys.matches(data, "tui.select.confirm")) this.act(item, "edit");
    else if (matchesKey(data, "alt+s")) this.act(item, "toggle");
    else if (matchesKey(data, "delete")) this.act(item, "delete");
  }

  invalidate(): void {}
}

/** Where the rows that move or go as more loads sit: each by the entry before it. */
function places(rows: readonly TranscriptItem[]): string {
  let before = 0;
  const found: string[] = [];
  for (const row of rows) {
    if (row.kind === "entry" && row.entry.head === undefined) before = row.entry.id;
    else
      found.push(
        `${row.kind === "entry" ? row.entry.id : row.kind === "gap" ? `gap ${row.upTo}` : "earlier"}@${before}`,
      );
  }
  return found.join();
}

/**
 * The chat document. Layout renders the whole scroll content every frame, so re-rendering every entry made each
 * frame cost grow with the conversation. Children before the settled index keep their lines per width until
 * `changed` names one of them or the tree is invalidated; later children render every frame. Every loaded entry stays
 * mounted, so scrollback, selection, and search reach all of them.
 */
class Chat extends Container {
  private settled = 0;
  private cache: { width: number; lines: string[]; heights: number[] } | undefined;
  private live: { width: number; heights: number[] } | undefined;
  // Hosts one child at a time so Container's own dispatch translates mouse events into it.
  private readonly hit = new Container();

  /** Draws row `row` with its first `columns` columns blank, while set. */
  cover: { row: number; columns: number } | undefined;

  /** Children before `index` change only through `changed`. */
  settle(index: number): void {
    this.settled = index;
  }

  changed(child: Component): void {
    if (this.cache === undefined) return;
    const index = this.children.lastIndexOf(child);
    if (index !== -1 && index < this.cache.heights.length) this.cache = undefined;
  }

  /** The children `build` adds, kept out of the chat. */
  collect(build: () => void): Component[] {
    const kept = this.children;
    this.children = [];
    try {
      build();
      return this.children;
    } finally {
      this.children = kept;
    }
  }

  /** Puts `added` before the child `next`, or at the end. */
  insert(added: readonly Component[], next: Component | undefined): void {
    const index = next === undefined ? -1 : this.children.indexOf(next);
    this.children.splice(index === -1 ? this.children.length : index, 0, ...added);
    this.cache = undefined;
  }

  /** The row a child starts at, as last rendered. */
  top(child: Component): number | undefined {
    const index = this.children.indexOf(child);
    if (index === -1 || this.live === undefined || this.cache === undefined) return undefined;
    let top = 0;
    for (let at = 0; at < index; at++)
      top += this.cache.heights[at] ?? this.live.heights[at - this.cache.heights.length] ?? 0;
    return top;
  }

  /** `top` of every child. */
  tops(): Map<Component, number> {
    const tops = new Map<Component, number>();
    if (this.live === undefined || this.cache === undefined) return tops;
    const heights = [...this.cache.heights, ...this.live.heights];
    let top = 0;
    for (const [index, child] of this.children.entries()) {
      tops.set(child, top);
      top += heights[index] ?? 0;
    }
    return tops;
  }

  override invalidate(): void {
    this.cache = undefined;
    super.invalidate();
  }

  override clear(): void {
    super.clear();
    this.settled = 0;
    this.cache = undefined;
  }

  override removeChild(component: Component): void {
    super.removeChild(component);
    this.settled = Math.min(this.settled, this.children.length);
    this.cache = undefined;
  }

  override render(width: number): string[] {
    const lines = this.lines(width);
    const { cover } = this;
    const line = cover === undefined ? undefined : lines[cover.row];
    if (cover === undefined || line === undefined) return lines;
    const rest = sliceByColumn(line, cover.columns, width, true);
    return lines.with(cover.row, " ".repeat(cover.columns) + rest);
  }

  private lines(width: number): string[] {
    const settled = Math.min(this.settled, this.children.length);
    if (this.cache?.width !== width || this.cache.heights.length > settled)
      this.cache = { width, lines: [], heights: [] };
    const cache = this.cache;
    if (cache.heights.length < settled) {
      const lines = [...cache.lines];
      for (const child of this.children.slice(cache.heights.length, settled)) {
        const rendered = child.render(width);
        cache.heights.push(rendered.length);
        for (const line of rendered) lines.push(line);
      }
      cache.lines = lines;
    }
    this.live = { width, heights: [] };
    if (settled === this.children.length) return cache.lines;
    const lines = [...cache.lines];
    for (const child of this.children.slice(settled)) {
      const rendered = child.render(width);
      this.live.heights.push(rendered.length);
      for (const line of rendered) lines.push(line);
    }
    return lines;
  }

  override handleMouse(event: TuiMouseEvent): ReturnType<Container["handleMouse"]> {
    const cache = this.cache;
    if (cache?.width !== event.width || this.live?.width !== event.width)
      return super.handleMouse(event);
    const settled = cache.heights.length;
    let top = 0;
    for (const [index, child] of this.children.entries()) {
      const height = index < settled ? cache.heights[index] : this.live.heights[index - settled];
      if (height === undefined) break;
      if (event.y >= top && event.y < top + height) {
        this.hit.children = [child];
        return this.hit.handleMouse({ ...event, y: event.y - top, height });
      }
      top += height;
    }
    return undefined;
  }
}

/** Marks the search's selected match in a frame; zero-width, and gone before the frame reaches the terminal. */
const SELECTED = "\x1b_monchu:match\x07";

/**
 * Pi's screen. Its search remembers the selected match by row, so rows loaded above would leave another one selected;
 * this says where the selected match was drawn, and searches again from a row.
 */
class Screen extends TuiAltScreen {
  /** Pi's search box, the one overlay here. */
  private search: Component | undefined;
  /** Where in the chat the search's selected match starts, as last drawn; `undefined` when none was. */
  match: { row: number; column: number } | undefined;
  private readonly scrollTop: () => number;

  constructor(terminal: Terminal, directory: string, scrollTop: () => number) {
    // As in Pi, the editor draws its own cursor; a shown hardware cursor is moved and re-shown every frame.
    super(terminal, false, directory, {
      // A tap on any OSC 8 link, such as a markdown link in a reply, opens it in the browser.
      openUrl: (url) => void openUrl(url),
      searchCurrentMatchStyle: (text) => `${SELECTED}\x1b[1;7m${text}\x1b[22;27m`,
    });
    this.scrollTop = scrollTop;
    // What gets here goes to the search box, after Pi took the keys that move between matches or scroll. A changed query
    // shows its match, if it has one, in the next frame.
    this.addInputListener(() => {
      if (this.hasOverlay()) this.match = undefined;
      return undefined;
    });
  }

  /**
   * Searches again for what is typed: `from` gets the search to run, which selects the first match from the top of the
   * view as it is then. Pi searches anew only when the query changes, so a character no text has is typed and deleted.
   */
  searchAgain(from: (search: () => void) => void): void {
    this.search?.handleInput?.("\u200b");
    this.renderNow();
    from(() => this.search?.handleInput?.("\x7f"));
  }

  override showOverlay(...overlay: Parameters<TuiAltScreen["showOverlay"]>) {
    [this.search] = overlay;
    this.match = undefined;
    return super.showOverlay(...overlay);
  }

  protected override compositeOverlays(lines: string[], width: number, height: number): string[] {
    const row = lines.findIndex((line) => line.includes(SELECTED));
    const [before] = lines[row]?.split(SELECTED, 1) ?? [];
    if (before === undefined) return super.compositeOverlays(lines, width, height);
    this.match = { row: this.scrollTop() + row, column: visibleWidth(before) };
    return super.compositeOverlays(
      lines.map((line) => line.replaceAll(SELECTED, "")),
      width,
      height,
    );
  }
}

/** A line of the chat: an entry, and how many rows into it. */
type Place = { entry: number; offset: number };

/** The chat's viewport: it follows the newest line until the reader scrolls back, and says when it moved. */
class ChatView extends ScrollView {
  private still = false;
  private readonly moved: () => void;

  constructor(chat: Chat, moved: () => void) {
    super(chat, { follow: "end", primary: true, overscroll: "chain" });
    this.moved = moved;
  }

  override updateLayout(
    contentHeight: number,
    viewportHeight: number,
    requestRender: () => void,
  ): void {
    super.updateLayout(contentHeight, viewportHeight, requestRender);
    this.moved();
  }

  /** Shows row `top` of content that is now `contentHeight` rows, without following its end. */
  hold(top: number, contentHeight: number, requestRender: () => void): void {
    super.updateLayout(contentHeight, this.viewportHeight, requestRender);
    this.scrollTo(top, { disableFollow: true });
  }

  /** Runs `act` with row `top` at the top of the view, even one too near the end to scroll there, then goes back. */
  from(top: number, act: () => void): void {
    const { scrollTop, isFollowingEnd, viewportHeight } = this;
    this.hold(top, top + viewportHeight, () => {});
    act();
    this.hold(scrollTop, scrollTop + viewportHeight, () => {});
    if (isFollowingEnd) this.scrollToEnd();
  }

  /** Runs `act` with the view staying where it is, whatever asks it to scroll. */
  stay(act: () => void): void {
    this.still = true;
    try {
      act();
    } finally {
      this.still = false;
    }
  }

  override scrollTo(...to: Parameters<ScrollView["scrollTo"]>): void {
    if (!this.still) super.scrollTo(...to);
  }
}

/** Input editing stays local, but secret contents are never rendered or added to editor history. */
class SecretInput extends Input {
  override render(width: number): string[] {
    return ["•".repeat(Math.min(this.getValue().length, Math.max(0, width - 1)))];
  }
}

const PASTE_START = "\x1b[200~";
const PASTE_END = "\x1b[201~";

/** A file the user attached in this terminal, waiting for the next message. */
export type LocalFile = { name: string; data: Uint8Array };

/** What the terminal asks of its owner; input admission and every side effect stay there. */
type Handlers = {
  submit(text: string, whenBusy: WhenBusy, files: readonly LocalFile[]): void;
  /** Ctrl+V (Alt+V on Windows): attach the clipboard's files or image, else type its text. */
  pasteClipboard?(): void;
  /** A terminal paste, such as a dropped file's path; true when it was attached instead of typed. */
  pasted?(text: string): boolean;
  editQueued(id: number, change: QueueChange): void;
  abort(): void;
  exit(): void;
  /** The reader nears entries the client hasn't loaded: load a page of them. False when it failed. */
  loadMore?(row: Missing): Promise<boolean>;
  /** The reader opens search: load the context the model sees. */
  loadContext?(): void;
};

/** Pi's viewport/editor/message components over committed Durable views. No agent loop lives here. */
export class MonchuTui {
  readonly ui: Screen;
  private readonly chat = new Chat();
  private readonly workers = new Container();
  private readonly queue = new Container();
  private readonly status = new Container();
  private readonly tray = new Container();
  private files: LocalFile[] = [];
  private readonly editorContainer = new Container();
  private readonly footer = new Footer();
  private readonly editor: Editor;
  private readonly transcript: ChatView;
  private readonly tools = new Map<string, ToolExecutionComponent>();
  private readonly cards: ToolExecutionComponent[] = [];
  private readonly workerMessages: WorkerMessageComponent[] = [];
  private readonly unfinished = new Set<ToolExecutionComponent>();
  private readonly streamedCalls = new Set<string>();
  /** Notices posted since the last apply, which places each after an entry. */
  private readonly posted: { text: string; kind: NoticeKind }[] = [];
  /** Placed notices, each after the entry it follows; `undefined` when no entry was shown. */
  private readonly notices: { text: string; kind: NoticeKind; after: number | undefined }[] = [];
  /** Each entry in the chat, with its first child there; `undefined` when it draws nothing of its own. */
  private readonly rendered = new Map<number, Component | undefined>();
  /** The last entry in the chat, which notices posted now follow, and the newest one seen. */
  private last: number | undefined;
  private newest = 0;
  /** What moves or goes as more loads: context marks and rows for what isn't loaded, and where each was placed. */
  private loose: Component[] = [];
  private loosePlaces = "";
  private readonly missing = new Map<Component, Missing>();
  private loadingMore = false;
  private searching = false;
  /** Where the reader was when a page failed to load: it is asked for again once they move. */
  private failedAt: number | undefined;
  /** Results shown without their call, which a page not loaded yet has. */
  private readonly orphans = new Map<
    string,
    { card: ToolExecutionComponent; message: ToolResultMessage; entry: number }
  >();
  // The shown entries' short ids, and the chat child that renders each, to repaint one whose unique prefix grows.
  private readonly ids = new ShortIds();
  private readonly labeled = new Map<string, Component>();
  private applied: Loaded | undefined;
  private workersLine = "";
  private streaming: Container | undefined;
  private streamingText = "";
  private loader: Loader | undefined;
  private statusText = "";
  private expanded = false;
  private lastCtrlC = 0;
  private selector: (Component & Focusable) | undefined;
  private loginCancel: (() => void) | undefined;
  // The sign-in URL shown, which Alt+O opens and Ctrl+X copies; its hint row reports what happened.
  private loginUrl: { url: string; hint: Text } | undefined;
  private readonly loginStatus = new Container();
  private readonly loginPrompt = new Container();
  private conversationId: number | undefined;
  private cwd: string;
  // What a message sent to a busy conversation does; Alt+S toggles it for the root and workers alike.
  private mode: WhenBusy = "followUp";
  private queueItems: readonly QueuedItem[] = [];
  // A queued message open in the editor, and the draft it set aside; Enter saves the edit, Esc cancels it.
  private editing: { id: number; draft: string } | undefined;
  private readonly handlers: Handlers;
  private readonly home: string;
  // Every command and `/skill:<name>`, for Enter while the typeahead's list is open.
  private commandNames = new Set<string>();

  constructor(terminal: Terminal, home: string, handlers: Handlers) {
    this.handlers = handlers;
    this.cwd = home;
    this.transcript = new ChatView(this.chat, () => this.loadNear());
    this.ui = new Screen(terminal, home, () => this.transcript.scrollTop);
    this.editor = new Editor(
      this.ui,
      {
        borderColor: (text) => getSelectListTheme().selectedText(text),
        selectList: getSelectListTheme(),
      },
      { paddingX: 1 },
    );
    this.home = home;
    this.setSkills([]);
    this.editor.onSubmit = (text) => {
      if (!text.trim() && (this.files.length === 0 || this.editing !== undefined)) return;
      if (this.editing !== undefined) {
        handlers.editQueued(this.editing.id, { kind: "text", text });
        this.endEdit();
        return;
      }
      if (text.trim()) this.editor.addToHistory(text);
      this.editor.setText("");
      handlers.submit(text, this.mode, this.takeFiles());
    };
    this.editorContainer.addChild(this.editor);
    const dock = new VStack([
      { component: this.workers, shrink: 1, minSize: 0 },
      { component: this.queue, shrink: 1, minSize: 0 },
      { component: this.status, shrink: 1, minSize: 0 },
      { component: this.tray, shrink: 1, minSize: 0 },
      { component: this.editorContainer, shrink: 1, minSize: 3 },
      { component: this.footer, shrink: 1, minSize: 0 },
    ]);
    for (const component of [
      this.chat,
      this.workers,
      this.queue,
      this.status,
      this.tray,
      this.editorContainer,
      this.footer,
    ])
      this.ui.addChild(component);
    this.ui.setLayoutRoot(
      new VStack([
        { component: this.transcript, basis: 0, grow: 1, shrink: 1, minSize: 1 },
        { component: dock, basis: "auto", grow: 0, shrink: 1, minSize: 3 },
      ]),
    );
    this.ui.setFocus(this.editor);
    this.showMode();
    this.ui.addInputListener((data) => {
      if (this.loginCancel !== undefined) {
        if (matchesKey(data, "ctrl+c") || matchesKey(data, "escape")) {
          this.loginCancel();
          return { consume: true };
        }
        // Pi's copy key; Alt+O opens, since Ctrl+O expands tool output.
        if (this.loginUrl !== undefined && matchesKey(data, "alt+o")) {
          this.openLoginUrl();
          return { consume: true };
        }
        if (this.loginUrl !== undefined && matchesKey(data, "ctrl+x")) {
          const { url, hint } = this.loginUrl;
          void copyText(url, (sequence) => this.ui.terminal.write(sequence)).then((how) => {
            hint.setText(theme.fg("success", `URL ${how}`));
            this.ui.requestRender();
          });
          return { consume: true };
        }
        return;
      }
      if (this.selector) return;
      // The typeahead's list can lag a burst of typing, a phone keyboard's whole words, or a paste: Enter would then
      // apply a suggestion for an older prefix. A command already typed in full, or with arguments, goes as typed.
      if (
        this.editor.isShowingAutocomplete() &&
        getKeybindings().matches(data, "tui.input.submit") &&
        this.typedInFull(this.editor.getText())
      ) {
        // Setting the same text closes the list; the editor then submits it unchanged.
        this.editor.setText(this.editor.getExpandedText());
        return;
      }
      if (matchesKey(data, "ctrl+c")) {
        // As in Pi: clear the editor; a second press within 500 ms exits.
        const now = Date.now();
        if (now - this.lastCtrlC < 500) handlers.exit();
        else {
          this.lastCtrlC = now;
          this.editor.setText("");
          this.ui.requestRender();
        }
        return { consume: true };
      }
      if (matchesKey(data, "escape") && !this.editor.isShowingAutocomplete()) {
        if (this.editing !== undefined) this.endEdit();
        else handlers.abort();
        return { consume: true };
      }
      if (matchesKey(data, process.platform === "win32" ? "alt+v" : "ctrl+v")) {
        handlers.pasteClipboard?.();
        return { consume: true };
      }
      // The terminal delivers a bracketed paste whole.
      if (
        data.startsWith(PASTE_START) &&
        data.endsWith(PASTE_END) &&
        this.editing === undefined &&
        handlers.pasted?.(data.slice(PASTE_START.length, -PASTE_END.length))
      )
        return { consume: true };
      if (matchesKey(data, "alt+q") && this.editing === undefined) {
        this.openQueue();
        return { consume: true };
      }
      if (matchesKey(data, "alt+s")) {
        this.mode = this.mode === "steer" ? "followUp" : "steer";
        this.showMode();
        return { consume: true };
      }
      if (matchesKey(data, "ctrl+d") && !this.editor.getText()) {
        handlers.exit();
        return { consume: true };
      }
      if (matchesKey(data, "ctrl+o")) {
        this.expanded = !this.expanded;
        for (const card of this.cards) card.setExpanded(this.expanded);
        for (const message of this.workerMessages) message.setExpanded(this.expanded);
        this.ui.requestRender();
        return { consume: true };
      }
      return;
    });
  }

  /** The typeahead: every command with its help and usage, then each skill as `skill:<name>` with its description. */
  /** A slash command with arguments after it, or exactly a known command or skill. */
  private typedInFull(text: string): boolean {
    const [, command = "", args] = /^(\/\S*)(\s[\s\S]*)?$/.exec(text.trimStart()) ?? [];
    if (!command) return false;
    return args !== undefined || this.commandNames.has(command);
  }

  setSkills(
    skills: readonly { name: string; description: string }[],
    plugins: readonly { name: string; usage: string; help: string }[] = [],
  ): void {
    const all = clientCommands("terminal", plugins);
    this.commandNames = new Set([
      ...all.map(([command]) => command),
      ...skills.map((skill) => `/skill:${skill.name}`),
    ]);
    this.editor.setAutocompleteProvider(
      new CombinedAutocompleteProvider(
        [
          ...all.map(([command, { usage, help }]) => ({
            name: command.slice(1),
            description: help,
            ...(usage ? { argumentHint: usage } : {}),
            ...(command === "/pin"
              ? { getArgumentCompletions: (prefix: string) => this.pinCompletions(prefix) }
              : {}),
          })),
          ...skills.map((skill) => ({
            name: `skill:${skill.name}`,
            description: skill.description,
            argumentHint: "[text]",
          })),
        ],
        this.home,
      ),
    );
  }

  start(): void {
    this.ui.start();
  }

  stop(): void {
    this.loader?.stop();
    this.ui.stop();
  }

  beginLogin(cancel: () => void): void {
    this.loginCancel = cancel;
    this.editorContainer.clear();
    this.editorContainer.addChild(this.loginStatus);
    this.editorContainer.addChild(this.loginPrompt);
    this.loginMessage("Login · Esc / Ctrl-C to cancel");
  }

  /**
   * Login status text; with `url`, the URL first on rows of its own with no padding, so a selection copies only the
   * URL, then a hint row: a tap or Alt+O opens it in the browser and Ctrl+X copies it. `open` also opens it at once,
   * as Pi opens a sign-in URL.
   */
  loginMessage(message: string, url?: string, open = false): void {
    this.loginStatus.clear();
    this.loginUrl = undefined;
    if (url !== undefined) {
      const hint = new Text("", 1, 0);
      this.loginUrl = { url, hint };
      this.setLoginHint();
      this.loginStatus.addChild(new Text(theme.fg("muted", "Open in the browser:"), 1, 0));
      this.loginStatus.addChild(
        new MouseRegion(new LinkRows(url), (event) => {
          if (event.type !== "click" || event.button !== "left") return undefined;
          this.openLoginUrl();
          return { handled: true };
        }),
      );
      this.loginStatus.addChild(hint);
    }
    if (message) this.loginStatus.addChild(new Text(message, 1, 0));
    if (open) this.openLoginUrl();
    this.ui.requestRender();
  }

  private setLoginHint(status?: string): void {
    const muted = getSelectListTheme().description;
    this.loginUrl?.hint.setText(status ?? muted("tap or Alt+O to open · Ctrl+X to copy"));
  }

  private openLoginUrl(): void {
    const shown = this.loginUrl;
    if (shown === undefined) return;
    void openUrl(shown.url).then((opened) => {
      if (this.loginUrl !== shown) return;
      this.setLoginHint(
        opened
          ? `${theme.fg("success", "opened in the browser")}${getSelectListTheme().description(" · Alt+O again · Ctrl+X copy")}`
          : theme.fg("error", "no browser launcher; Ctrl+X to copy"),
      );
      this.ui.requestRender();
    });
  }

  /** Dedicated, ephemeral controls; no notices, chat submissions, autocomplete or editor history. */
  promptLogin(prompt: AuthPrompt, signal: AbortSignal): Promise<string> {
    const abort = prompt.signal === undefined ? signal : AbortSignal.any([signal, prompt.signal]);
    return new Promise((resolve, reject) => {
      const cancel = () => finish(undefined);
      const finish = (value: string | undefined) => {
        abort.removeEventListener("abort", cancel);
        this.loginPrompt.clear();
        this.ui.setFocus(this.loginStatus);
        this.ui.requestRender();
        if (value === undefined) reject(new Error("Login cancelled"));
        else resolve(value);
      };
      if (abort.aborted) {
        finish(undefined);
        return;
      }
      abort.addEventListener("abort", cancel, { once: true });
      this.loginPrompt.clear();
      this.loginPrompt.addChild(new Text(prompt.message, 1, 0));
      if (prompt.type === "select") {
        const list = new SelectList(
          prompt.options.map((option) => ({
            value: option.id,
            label: option.label,
            ...(option.description === undefined ? {} : { description: option.description }),
          })),
          6,
          getSelectListTheme(),
        );
        list.onSelect = (item) => finish(item.value);
        list.onCancel = cancel;
        this.loginPrompt.addChild(list);
        this.ui.setFocus(list);
      } else {
        const input = prompt.type === "secret" ? new SecretInput() : new Input();
        input.onSubmit = (value) => {
          input.setValue("");
          finish(value);
        };
        input.onEscape = cancel;
        this.loginPrompt.addChild(input);
        this.ui.setFocus(input);
      }
      this.ui.requestRender();
    });
  }

  endLogin(): void {
    this.loginCancel = undefined;
    this.loginUrl = undefined;
    this.loginStatus.clear();
    this.loginPrompt.clear();
    this.restoreEditor();
  }

  choose(title: string, items: SelectItem[], select: (value: string) => void): void {
    this.selector = new ListSelector(
      title,
      items,
      (value) => {
        this.restoreEditor();
        select(value);
      },
      () => this.restoreEditor(),
    );
    this.editorContainer.clear();
    this.editorContainer.addChild(this.selector);
    this.ui.setFocus(this.selector);
    this.ui.requestRender();
  }

  /** Shows a selector in the editor's place until its owner calls `closeSelector`. */
  showSelector(selector: Component & Focusable): void {
    this.selector = selector;
    this.editorContainer.clear();
    this.editorContainer.addChild(selector);
    this.ui.setFocus(selector);
    this.ui.requestRender();
  }

  closeSelector(): void {
    this.restoreEditor();
  }

  /** Lists the root and every worker in the editor's place; `updateAgents` keeps it live while open. */
  openAgents(rows: readonly AgentRow[], shown: string, select: (value: string) => void): void {
    this.showSelector(
      new AgentsPanel(
        rows,
        shown,
        (value) => {
          this.restoreEditor();
          select(value);
        },
        () => this.restoreEditor(),
      ),
    );
  }

  updateAgents(rows: readonly AgentRow[]): void {
    if (!(this.selector instanceof AgentsPanel)) return;
    this.selector.update(rows);
    this.ui.requestRender();
  }

  /** Lists every root in the editor's place; `updateRoots` keeps it live while open. Opening a root closes it. */
  openRoots(
    roots: readonly RootSummary[],
    shown: string,
    actions: Omit<RootActions, "close">,
  ): void {
    this.showSelector(
      new RootsPanel(
        roots,
        shown,
        {
          ...actions,
          open: (id) => {
            this.restoreEditor();
            actions.open(id);
          },
          close: () => this.restoreEditor(),
        },
        () => this.ui.requestRender(),
      ),
    );
  }

  updateRoots(roots: readonly RootSummary[]): void {
    if (!(this.selector instanceof RootsPanel)) return;
    this.selector.update(roots);
    this.ui.requestRender();
  }

  /** The shown conversation's messages whose id starts with `prefix`, newest first, with who sent them and their start. */
  private pinCompletions(prefix: string): { value: string; label: string; description: string }[] {
    const typed = prefix.trim().toLowerCase();
    return (this.applied?.entries ?? [])
      .filter(addressable)
      .toReversed()
      .map((entry) => ({ code: shortId(entry.id), message: messageOf(entry) }))
      .filter(({ code }) => code.startsWith(typed))
      .slice(0, 30)
      .map(({ code, message }) => ({
        value: code,
        label: code,
        description: `${message?.from ?? ""}: ${message?.text.replace(/\s+/g, " ").slice(0, 80) ?? ""}`,
      }));
  }

  /** Shows the pinned messages in the editor's place until Esc or Ctrl-C closes it; `unpin` acts at once. */
  openPins(
    pins: readonly PinnedMessage[],
    roots: readonly RootSummary[],
    query: string,
    unpin: (pin: PinnedMessage) => void,
  ): void {
    this.showSelector(
      new PinsPanel(
        pins,
        roots,
        query,
        unpin,
        () => this.ui.terminal.rows,
        () => this.restoreEditor(),
      ),
    );
  }

  /** The pins as another client or this one changed them, for an open pins panel. */
  updatePins(pins: readonly PinnedMessage[]): void {
    if (!(this.selector instanceof PinsPanel)) return;
    this.selector.update(pins);
    this.ui.requestRender();
  }

  /** Shows the goals list in the editor's place, with drilldown, until Esc, q or Ctrl-C closes it. */
  openGoals(goals: readonly GoalRow[], seen: (goal: Goal) => void): void {
    this.showSelector(
      new GoalsPanel(
        goals,
        seen,
        () => this.ui.terminal.rows,
        () => this.restoreEditor(),
      ),
    );
  }

  private restoreEditor(): void {
    this.selector = undefined;
    this.editorContainer.clear();
    this.editorContainer.addChild(this.editor);
    this.ui.setFocus(this.editor);
    this.renderQueue();
  }

  /**
   * Lists the shown conversation's queue in the editor's place. Enter opens a message in the editor; a worker notice
   * opens only its body, and routing advice and system notices are not editable. Alt+S and Delete apply at once.
   */
  openQueue(): void {
    this.selector = new QueuePanel(
      this.queueItems,
      (item, action) => {
        if (action === "toggle")
          this.handlers.editQueued(item.id, {
            kind: "mode",
            mode: item.mode === "steer" ? "followUp" : "steer",
          });
        else if (action === "delete") this.handlers.editQueued(item.id, { kind: "delete" });
        else if (systemNoticeSummary(item.text) === undefined) {
          this.editing = { id: item.id, draft: this.editor.getText() };
          this.restoreEditor();
          this.editor.setText(parseWorkerNotice(item.text)?.text ?? item.text);
          this.showMode();
        }
      },
      () => this.restoreEditor(),
    );
    this.editorContainer.clear();
    this.editorContainer.addChild(this.selector);
    this.ui.setFocus(this.selector);
    // The panel lists the queue; the dock would repeat it.
    this.renderQueue();
  }

  /** Leave a queued message's edit, saved or not: the set-aside draft returns, then the queue reopens. */
  private endEdit(): void {
    this.editor.setText(this.editing?.draft ?? "");
    this.editing = undefined;
    this.showMode();
    this.openQueue();
  }

  private renderQueue(): void {
    this.queue.clear();
    if (!(this.selector instanceof QueuePanel)) {
      for (const item of this.queueItems)
        this.queue.addChild(new TruncatedText(queuedLine(item), 1, 0));
      if (this.queueItems.some((item) => item.mode !== "write"))
        this.queue.addChild(
          new TruncatedText(
            getSelectListTheme().description("↳ Alt+Q to edit, steer or delete"),
            1,
            0,
          ),
        );
    }
    this.ui.requestRender();
  }

  /** Put withdrawn queued messages back in the editor, oldest first, ahead of anything already typed. */
  /** Files for the next message, shown above the editor until it goes or `/attach clear` drops them. */
  attachFiles(files: readonly LocalFile[]): void {
    this.files.push(...files);
    this.showTray();
  }

  /** Drops the waiting files; returns how many there were. */
  detachFiles(): number {
    return this.takeFiles().length;
  }

  /** Types `text` at the cursor, as a paste would. */
  insertText(text: string): void {
    this.editor.insertTextAtCursor(text);
    this.ui.requestRender();
  }

  private takeFiles(): LocalFile[] {
    const files = this.files;
    this.files = [];
    this.showTray();
    return files;
  }

  private showTray(): void {
    this.tray.clear();
    if (this.files.length > 0)
      this.tray.addChild(
        new Text(
          getSelectListTheme().description(
            `attached · ${this.files.map((file) => `${file.name} ${formatBytes(file.data.length)}`).join(", ")} · /attach clear drops`,
          ),
          1,
          0,
        ),
      );
    this.ui.requestRender();
  }

  restoreQueued(texts: readonly string[]): void {
    const combined = [...texts, this.editor.getText()].filter((text) => text.trim());
    this.editor.setText(combined.join("\n\n"));
    this.ui.requestRender();
  }

  /**
   * Steer mode is yellow on the editor's border and named in the footer; follow-up colors the border by the shown
   * conversation's thinking level, as Pi does.
   */
  private showMode(): void {
    const steer = this.mode === "steer";
    const color = steer ? "warning" : thinkingColor(this.footer.state.thinking);
    this.editor.borderColor = (text) => theme.fg(color, text);
    this.setFooter({ steer, editing: this.editing !== undefined });
  }

  /** Change footer fields; renders only when what it shows changed. */
  setFooter(change: Partial<FooterState>): void {
    const next = { ...this.footer.state, ...change };
    if (JSON.stringify(next) === JSON.stringify(this.footer.state)) return;
    this.footer.state = next;
    this.ui.requestRender();
  }

  /** Pi's startup header, placed as a notice so a view switch keeps it. */
  intro(home: string, version: string): void {
    this.notice(`${version} · /help · home ${shortPath(home)}`, "intro");
  }

  notice(text: string, kind: NoticeKind = "system"): void {
    this.posted.push({ text, kind });
    this.chat.addChild(new Spacer(1));
    this.chat.addChild(new Text(noticeLine(text, kind), 1, 0));
    this.ui.requestRender();
  }

  setWorkers(items: readonly { name: string; status: AgentStatus }[]): void {
    // Every revision of any shown or worker view lands here; render only when the styled line changes.
    // Counts only: /agents lists every worker, and the footer names the one shown.
    const muted = getSelectListTheme().description;
    const counts = (["working", "idle"] as const).flatMap((status) => {
      const count = items.filter((item) => item.status === status).length;
      return count ? [statusText(status).replace(status, `${count} ${status}`)] : [];
    });
    const line = items.length
      ? `${muted("Workers · ")}${counts.join(muted(" · "))}${muted(" · /agents")}`
      : "";
    if (line === this.workersLine) return;
    this.workersLine = line;
    this.workers.clear();
    // A blank row keeps the bar apart from the last message's timestamp.
    if (line) {
      this.workers.addChild(new Spacer(1));
      this.workers.addChild(new TruncatedText(line, 1, 0));
    }
    this.ui.requestRender();
  }

  apply(view: Loaded, selected?: string, force = false): void {
    // Worker revisions re-show the unchanged root view; skip the full-frame render it would cost.
    if (!force && view === this.applied) return;
    const state = presentation(view);
    this.cwd = state.cwd ?? this.cwd;
    const same = this.conversationId === view.conversation.id;
    const end = view.rows.findLastIndex(
      (row) => row.kind === "entry" && this.rendered.has(row.entry.id),
    );
    const added = view.rows.slice(end + 1);
    const rebuilt =
      force ||
      !same ||
      (this.streaming !== undefined &&
        // The streamed reply was dropped, or its entry is among those a lost link missed.
        ((state.partial === undefined &&
          !added.some((row) => row.kind === "entry" && row.entry.kind === "pi.assistant")) ||
          added.some((row) => row.kind === "gap")));
    // A compaction commits a context marker; one already shown, or shown on opening or as history loads, is not news.
    const mark = contextMarker(view.entries);
    const compacted =
      same && this.rendered.size > 0 && CompactionEntry.is(mark) && mark.id > this.newest
        ? mark.data.reason
        : undefined;
    const reader = same ? this.reader() : undefined;
    const searching = this.ui.hasOverlay();
    const found = searching && same ? this.ui.match : undefined;
    const match = found === undefined ? undefined : this.placeOf(found.row);
    const rows = this.applied?.rows;
    let moved = rebuilt;
    this.applied = view;
    this.conversationId = view.conversation.id;
    // A notice follows the entries shown when it was posted; a rebuild, such as a view switch, moves it below the new ones.
    if (!rebuilt)
      for (const notice of this.posted.splice(0))
        this.notices.push({ ...notice, after: this.last });
    if (rebuilt) {
      this.chat.clear();
      this.cards.length = 0;
      this.workerMessages.length = 0;
      this.tools.clear();
      this.unfinished.clear();
      this.streamedCalls.clear();
      this.rendered.clear();
      this.orphans.clear();
      this.missing.clear();
      this.loose = [];
      this.last = undefined;
      this.failedAt = undefined;
      this.ids.clear();
      this.labeled.clear();
      this.streaming = undefined;
      this.ui.resetTextSelection();
      for (const row of view.rows) this.addRow(row, true);
    } else if (rows !== view.rows) {
      moved = this.splice(view.rows.slice(0, end + 1));
      for (const row of added) this.addRow(row, false);
      if (moved) this.restore(reader);
    }
    const last = view.rows.findLast((row) => row.kind === "entry" && row.entry.head === undefined);
    if (last?.kind === "entry") this.last = last.entry.id;
    for (const entry of view.entries) this.newest = Math.max(this.newest, entry.id);
    this.loosePlaces = places(view.rows);
    if (rebuilt)
      for (const notice of this.posted.splice(0)) {
        this.addNotice(notice);
        this.notices.push({ ...notice, after: this.last });
      }
    // The summary's mark sits where its context starts, far above the reader; say so where they are looking.
    if (compacted !== undefined) this.notice(`context compacted · ${compacted}`);
    if (state.partial !== undefined) {
      if (!this.streaming) {
        this.streaming = new Container();
        this.streamingText = "";
        this.chat.addChild(this.streaming);
      }
      // A revision often moves only tool or status state; re-parse the reply only when its text grew.
      if (state.partial !== this.streamingText) {
        this.streamingText = state.partial;
        this.streaming.clear();
        if (state.partial)
          this.streaming.addChild(new Markdown(state.partial, 1, 1, getMarkdownTheme()));
      }
      for (const call of state.calls) {
        this.tool(call.name, call.id, call.arguments, !this.streamedCalls.has(call.id));
        this.streamedCalls.add(call.id);
      }
    }
    for (const output of state.output) {
      const card = this.tool(output.name, output.id);
      card.setArgsComplete();
      if (output.text || output.details !== undefined)
        card.updatePartialOutput(output.text, output.details);
    }
    if (rebuilt && reader === undefined) this.transcript.scrollToEnd();
    else if (rebuilt) this.restore(reader);
    // Cache everything before the first entry a run may still change: the streaming reply or an unfinished card.
    // Cards report later changes themselves, so once the run is over even a card left without a result settles.
    if (!state.busy) this.unfinished.clear();
    for (const card of this.unfinished) if (card.finished) this.unfinished.delete(card);
    let settled = this.chat.children.length;
    for (const component of [this.streaming, ...this.unfinished]) {
      const index = component === undefined ? -1 : this.chat.children.lastIndexOf(component);
      if (index !== -1) settled = Math.min(settled, index);
    }
    this.chat.settle(settled);
    this.queueItems = state.queue;
    if (this.selector instanceof QueuePanel) this.selector.update(state.queue);
    this.renderQueue();
    if (state.status !== this.statusText) {
      this.statusText = state.status;
      this.loader?.stop();
      this.status.clear();
      this.loader = state.status
        ? new Loader(
            this.ui,
            (text) => getSelectListTheme().selectedText(text),
            (text) => getSelectListTheme().description(text),
            state.status,
          )
        : undefined;
      if (this.loader) this.status.addChild(this.loader);
    }
    this.setFooter({ cwd: this.cwd, worker: selected, model: state.model });
    // The alt screen rewrites every changed row; a forced render would clear the screen first and flash.
    this.showMode();
    if (moved && searching) this.keepMatch(match, found?.column ?? 0);
  }

  private addNotice(notice: { text: string; kind: NoticeKind }): void {
    this.chat.addChild(new Spacer(1));
    this.chat.addChild(new Text(noticeLine(notice.text, notice.kind), 1, 0));
  }

  /** Adds a row at the chat's end; `replay` adds the notices once posted after it too. */
  private addRow(row: TranscriptItem, replay: boolean): void {
    const start = this.chat.children.length;
    if (row.kind !== "entry") {
      const text = row.kind === "earlier" ? "⋯ earlier messages" : "⋯ missed messages";
      const line = new Text(getSelectListTheme().description(text), 1, 0);
      this.chat.addChild(new Spacer(1));
      this.chat.addChild(line);
      this.missing.set(line, row);
      this.loose.push(...this.chat.children.slice(start));
      return;
    }
    const { entry } = row;
    const adopted = entry.kind === "pi.assistant" ? this.streaming : undefined;
    this.addEntry(entry);
    if (entry.head !== undefined) {
      this.loose.push(...this.chat.children.slice(start));
      return;
    }
    this.rendered.set(entry.id, adopted ?? this.chat.children[start]);
    // Notices about entries not loaded stay out until they are.
    if (replay)
      for (const notice of this.notices) if (notice.after === entry.id) this.addNotice(notice);
  }

  /**
   * Puts rows that came in among those already in the chat where they belong: loaded history, and context marks, which
   * sit where their context starts. False when nothing did.
   */
  private splice(rows: readonly TranscriptItem[]): boolean {
    if (
      places(rows) === this.loosePlaces &&
      rows.every(
        (row) =>
          row.kind !== "entry" || row.entry.head !== undefined || this.rendered.has(row.entry.id),
      )
    )
      return false;
    for (const child of this.loose) this.chat.removeChild(child);
    this.loose = [];
    this.missing.clear();
    // The reply streaming now is none of these.
    const { streaming } = this;
    const calls = [...this.streamedCalls];
    let run: TranscriptItem[] = [];
    const flush = (next: Component | undefined) => {
      if (run.length === 0) return;
      this.streaming = undefined;
      this.streamedCalls.clear();
      const built = this.chat.collect(() => {
        for (const row of run) this.addRow(row, true);
      });
      this.chat.insert(built, next);
      run = [];
    };
    for (const row of rows) {
      if (row.kind !== "entry" || !this.rendered.has(row.entry.id)) {
        run.push(row);
        continue;
      }
      const first = this.rendered.get(row.entry.id);
      if (first !== undefined) flush(first);
    }
    flush(streaming);
    this.streaming = streaming;
    for (const call of calls) this.streamedCalls.add(call);
    // A result whose call came in shows in the call's own card.
    for (const [id, { card, entry }] of this.orphans) {
      if (this.tools.get(id) === card) continue;
      this.orphans.delete(id);
      this.rendered.set(entry, undefined);
      this.cards.splice(this.cards.indexOf(card), 1);
      this.chat.removeChild(card);
    }
    this.ui.resetTextSelection();
    return true;
  }

  /** The entry at the top of the view and how far into it the reader is; `undefined` while they follow the end. */
  private reader(): Place | undefined {
    return this.transcript.isFollowingEnd ? undefined : this.placeOf(this.transcript.scrollTop);
  }

  /** The entry a chat row belongs to, and how far into it the row is. */
  private placeOf(at: number): Place | undefined {
    this.chat.render(this.ui.terminal.columns);
    const tops = this.chat.tops();
    // A result shown without its call goes once the call loads, so it can't hold the reader's place.
    const passing = new Set([...this.orphans.values()].map((orphan) => orphan.entry));
    let found: Place | undefined;
    for (const row of this.applied?.rows ?? []) {
      if (row.kind !== "entry" || passing.has(row.entry.id)) continue;
      const child = this.rendered.get(row.entry.id);
      const top = child === undefined ? undefined : tops.get(child);
      if (top === undefined) continue;
      const offset = at - top;
      if (found !== undefined && offset < 0) break;
      found = { entry: row.entry.id, offset };
    }
    return found;
  }

  /** Puts the reader back where they were once the chat's rows moved. */
  private restore(reader: Place | undefined): void {
    if (reader === undefined) return;
    const height = this.chat.render(this.ui.terminal.columns).length;
    const row = this.rowOf(reader);
    if (row !== undefined) this.transcript.hold(row, height, () => this.ui.requestRender());
  }

  /** The chat row a place is at now, as last rendered. */
  private rowOf({ entry, offset }: Place): number | undefined {
    const child = this.rendered.get(entry);
    const top = child === undefined ? undefined : this.chat.top(child);
    return top === undefined ? undefined : top + offset;
  }

  /**
   * Once the chat's rows moved under an open search, has it select the match it was on, `column` columns into a line,
   * wherever the reader is; or go to the first from the top of the view when it was on none.
   */
  private keepMatch(match: Place | undefined, column: number): void {
    this.ui.searchAgain((search) => {
      const row = match === undefined ? undefined : this.rowOf(match);
      if (row === undefined) {
        this.ui.match = undefined;
        search();
        return;
      }
      this.transcript.from(row, search);
      this.ui.match = { row, column };
      this.transcript.stay(() => {
        // The search takes the first match on the line, so any before the selected one is covered as it looks. It then
        // keeps the one it took, which stays in place as they come back.
        this.chat.cover = { row, columns: column };
        this.ui.renderNow();
        this.chat.cover = undefined;
        this.ui.renderNow();
      });
    });
  }

  /** Loads what isn't loaded within a screen of the reader, a page at a time; each page's own layout asks again. */
  private loadNear(): void {
    // Pi's search is the one overlay here. It reads what is loaded, so opening it loads the context the model sees.
    const searching = this.ui.hasOverlay();
    if (searching && !this.searching) this.handlers.loadContext?.();
    this.searching = searching;
    if (this.loadingMore || this.missing.size === 0) return;
    const { scrollTop, viewportHeight } = this.transcript;
    if (viewportHeight === 0 || this.failedAt === scrollTop) return;
    for (const [line, row] of this.missing) {
      const top = this.chat.top(line);
      if (top === undefined || top < scrollTop - viewportHeight) continue;
      if (top > scrollTop + 2 * viewportHeight) continue;
      const loading = this.handlers.loadMore?.(row);
      if (loading === undefined) return;
      this.loadingMore = true;
      void loading.then((loaded) => {
        this.loadingMore = false;
        this.failedAt = loaded ? undefined : this.transcript.scrollTop;
        this.ui.requestRender();
      });
      return;
    }
  }

  private addEntry(entry: EntryRecord): void {
    const shown = addressable(entry);
    const lengthened = shown ? this.ids.add(entry.id) : [];
    const time = shown ? stamp(sentAt(entry) ?? 0) : "";
    const label = (child: Component) => {
      this.labeled.set(shortId(entry.id), child);
      for (const code of lengthened) {
        const other = this.labeled.get(code);
        if (other !== undefined && other !== child) this.chat.changed(other);
      }
    };
    const worker = workerNotice(entry);
    const message = entry.model?.[0];
    if (worker) {
      const component = new WorkerMessageComponent(
        worker,
        () => `${theme.fg("dim", `${time} · `)}${shortIdLabel(this.ids, entry.id)}`,
        (changed) => {
          this.chat.changed(changed);
          this.ui.requestRender();
        },
      );
      component.setExpanded(this.expanded);
      this.workerMessages.push(component);
      this.chat.addChild(new Spacer(1));
      this.chat.addChild(component);
      label(component);
    } else if (entry.kind === "pi.user" && message?.role === "user") {
      const { text, files } = messageParts(message.content);
      const system = systemNoticeSummary(text);
      this.chat.addChild(new Spacer(1));
      if (system === undefined) {
        this.chat.addChild(new UserMessageComponent(text, files));
        const stampLine = new EntryStamp(this.ids, entry.id, time);
        this.chat.addChild(stampLine);
        label(stampLine);
      } else
        this.chat.addChild(new Text(getSelectListTheme().description(`system · ${system}`), 1, 0));
    } else if (entry.kind === "pi.assistant" && message?.role === "assistant") {
      const container = this.streaming ?? new Container();
      if (!this.streaming) this.chat.addChild(container);
      container.clear();
      // Monchu's component never renders private thinking content.
      container.addChild(new AssistantMessageComponent(message));
      // When the reply was sent, and its short id.
      if (shown) {
        container.addChild(new EntryStamp(this.ids, entry.id, time));
        label(container);
      }
      this.streaming = undefined;
      for (const part of message.content) {
        if (part.type !== "toolCall") continue;
        const streamed = this.streamedCalls.has(part.id);
        if (message.stopReason !== "toolUse" && !streamed) continue;
        const card = this.tool(part.name, part.id, part.arguments, !streamed);
        card.setArgsComplete();
        if (message.stopReason !== "toolUse")
          card.updateResult(
            {
              content: [{ type: "text", text: "Not run: the answer was interrupted." }],
              isError: true,
            },
            false,
          );
        const orphan = this.orphans.get(part.id);
        if (orphan !== undefined) card.updateResult(orphan.message);
      }
      this.streamedCalls.clear();
    } else if (entry.kind === "pi.tool-result" && message?.role === "toolResult") {
      const known = this.tools.has(message.toolCallId);
      const card = this.tool(message.toolName, message.toolCallId);
      card.updateResult(message);
      if (!known) this.orphans.set(message.toolCallId, { card, message, entry: entry.id });
    } else if (entry.kind === "pi.compaction") {
      this.chat.addChild(new Spacer(1));
      this.chat.addChild(
        new Text(getSelectListTheme().description("[Earlier context summarized]"), 1, 0),
      );
    } else if (entry.kind === "pi.reset") {
      this.chat.addChild(new Text(getSelectListTheme().description("[New context]"), 1, 0));
    }
  }

  private tool(name: string, id: string, args?: unknown, fresh = false): ToolExecutionComponent {
    const existing = fresh ? undefined : this.tools.get(id);
    if (existing) {
      if (args !== undefined) existing.updateArgs(args);
      return existing;
    }
    const card = new ToolExecutionComponent(name, args ?? {}, this.ui, this.cwd, (changed) =>
      this.chat.changed(changed),
    );
    this.unfinished.add(card);
    card.setExpanded(this.expanded);
    this.chat.addChild(card);
    this.cards.push(card);
    this.tools.set(id, card);
    return card;
  }
}
