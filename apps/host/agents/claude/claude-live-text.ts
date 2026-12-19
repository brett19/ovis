import { randomUUID } from "node:crypto";
import type { ConversationTurn, ServerMessage } from "../../../../packages/protocol/protocol.ts";

/**
 * Claude Code's reply as its terminal draws it, for a Chat that would otherwise wait for the session file. Claude Code
 * writes each content block to its `.jsonl` only once the block is finished (2.1.347: a 350-word answer drew a line
 * about every 0.4 s from 4.6 s on, and reached the file at 11.1 s), while its screen shows the block line by line:
 *
 *   ● Before electric light, a lighthouse was essentially a carefully tended fire raised as high as builders could
 *     manage. The earliest towers, like the famous Pharos of Alexandria, burned open fires of wood or coal at their
 *     …                                                     (nothing else under the block while it is drawn)
 *                                                                                      ◐ medium · /effort
 *   ──────────────────────────────────────────────────────────────────────────────────────────────────────────
 *   ❯
 *   ──────────────────────────────────────────────────────────────────────────────────────────────────────────
 *     ⏵⏵ auto mode on (shift+tab to cycle) · esc to interrupt · ← for agents
 *
 * The text is the drawn one (markdown rendered, lines wrapped at the pane's width), sent as ordinary live text deltas, so
 * every Chat shows it, an older app's too. A Chat keeps live text until its transcript read has the same words
 * (apps/web/src/lib/conversationStream.ts), which drawn text never is: so once the session file has the block, the host
 * sends the block's recorded text in its place before it says the transcript changed (ClaudeLiveText.recorded). The
 * Chat's read then finds what it shows, with nothing gone in between and nothing twice.
 */

/** a tool call's first line, `● Bash(ls)` or an MCP call: Claude's own text opens with ● too */
const CALL_RE = /^[●⏺]\s+(?:[\w.:/-]+|\S.* \(MCP\))\(/;
/** a collapsed group of tool calls, `Read 2 files (ctrl+o to expand)` */
const COLLAPSED_RE = /\(ctrl\+o\s+to\s+expand\)/i;
const RULE_RE = /^[─━]{8,}$/;
/** the rule over a named session's input box, its name near the right end: `──────── my-session ─` */
const NAMED_RULE_RE = /^─{2,}\s.*\s─+$/u;
const START_RE = /^[●⏺]\s/;
/** Claude's footer while a turn runs */
const WORKING_RE = /\besc to interrupt\b/i;
/** a status drawn right-aligned over the input box (`◐ medium · /effort`): far from the left edge */
const RIGHT_ALIGNED_RE = /^\s{20,}\S/;
const CJK_RE = /[\p{scx=Han}\p{scx=Hiragana}\p{scx=Katakana}\p{scx=Hangul}]/u;

export interface ClaudeDrawnReply {
  /** the block's first line, when its `●` is on the screen: null for the tail of a block taller than the screen */
  anchor: string | null;
  /** its lines as drawn, the bullet and the two-column indent taken off; paragraphs apart by one empty line */
  lines: string[];
}

export interface ClaudeScreenRead {
  /** the footer says a turn runs */
  working: boolean;
  /** the block Claude is drawing now: the last one over the input box with nothing under it, or null */
  reply: ClaudeDrawnReply | null;
}

/** What `screen` (Claude Code's visible rows, without colours) says about the reply it is drawing. */
export function readClaudeScreen(screen: string): ClaudeScreenRead {
  const rows = screen.split(/\r?\n/u).map((row) => row.trimEnd());
  // the input box: a rule, plain or carrying the session's name, with the `❯` prompt row right under it, the lowest one
  let box = -1;
  for (let index = rows.length - 2; index >= 0; index -= 1) {
    const rule = rows[index]!.trim();
    if ((RULE_RE.test(rule) || NAMED_RULE_RE.test(rule)) && /^\s*❯/u.test(rows[index + 1]!)) { box = index; break; }
  }
  if (box < 0) return { working: false, reply: null };
  const working = rows.slice(box + 1).some((row) => WORKING_RE.test(row));
  if (!working) return { working, reply: null };
  let index = box - 1;
  while (index >= 0 && (rows[index] === "" || RIGHT_ALIGNED_RE.test(rows[index]!))) index -= 1;
  const drawn: string[] = [];
  let anchor: string | null = null;
  for (; index >= 0; index -= 1) {
    const row = rows[index]!;
    if (row === "") drawn.unshift("");
    else if (START_RE.test(row)) {
      if (CALL_RE.test(row) || COLLAPSED_RE.test(row)) return { working, reply: null };
      const first = row.replace(/^[●⏺]\s+/u, "");
      drawn.unshift(first);
      anchor = first;
      break;
    } else if (row.startsWith("  ") && !/^\s*⎿/u.test(row)) drawn.unshift(row.slice(2));
    // a spinner (the block is done, or none is drawn yet), the user's prompt, a tool's output, a panel: not Claude's words
    else return { working, reply: null };
  }
  if (COLLAPSED_RE.test(drawn.join(" "))) return { working, reply: null };
  // a tail with no `●` must start at the screen's top row, or something else sat above it
  if (anchor === null && index >= 0) return { working, reply: null };
  const lines = drawn.reduce<string[]>((kept, line) => {
    if (line === "" && (kept.length === 0 || kept.at(-1) === "")) return kept;
    kept.push(line);
    return kept;
  }, []);
  while (lines.at(-1) === "") lines.pop();
  return lines.length === 0 ? { working, reply: null } : { working, reply: { anchor, lines } };
}

/**
 * The drawn lines as markdown: a paragraph's wrapped lines stay apart (CommonMark shows the break as a space), except
 * where both sides are Chinese, Japanese or Korean, which the wrap split mid-sentence with no space to show.
 */
export function drawnReplyText(lines: readonly string[]): string {
  let text = "";
  for (const [index, line] of lines.entries()) {
    if (index === 0) { text = line; continue; }
    const previous = lines[index - 1]!;
    if (line === "") text += "\n";
    else if (previous === "") text += `\n${line}`;
    else if (CJK_RE.test(previous.at(-1) ?? "") && CJK_RE.test(line[0] ?? "")) text += line;
    else text += `\n${line}`;
  }
  return text;
}

/**
 * `older` grown by `seen`, the tail of the same block after its start scrolled off the screen: where `seen`'s first
 * lines match a run of `older`'s, the rest follows them. Null when they share no such run.
 */
export function continueDrawnReply(older: readonly string[], seen: readonly string[]): string[] | null {
  const runs = (from: number, length: number, at: number): boolean => {
    for (let offset = 0; offset < length; offset += 1) if (older[from + offset] !== seen[at + offset]) return false;
    return seen.slice(at, at + length).some((line) => line !== "");
  };
  // the longest overlap first: `older`'s last lines are `seen`'s first, at least two of them (or all of `older`)
  for (let start = Math.max(0, older.length - seen.length); start < older.length; start += 1) {
    const overlap = older.length - start;
    if ((overlap >= 2 || overlap === older.length) && runs(start, overlap, 0)) return [...older.slice(0, start), ...seen];
  }
  // nothing new: the screen shows lines `older` already has
  for (let start = 0; start + seen.length <= older.length; start += 1) {
    if (runs(start, seen.length, 0)) return [...older];
  }
  return null;
}

type Delta = Extract<ServerMessage, { type: "conversation-delta" }>;

export const CLAUDE_LIVE_TEXT_WORKING_MS = 300;
export const CLAUDE_LIVE_TEXT_IDLE_MS = 1500;
/** How long after a turn ends a preview the session file never took is cleared (an interrupted reply) */
export const CLAUDE_LIVE_TEXT_CLEAR_MS = 3000;
/** How many of the drawn text's last letters and digits must be in a recorded text part for it to be that block */
const MATCH_LETTERS = 60;
const DONE_KEPT = 32;

interface PaneLiveText {
  /** the live text item the drawn block goes out as: a new one whenever a Chat must replace what it has */
  item: string | null;
  anchor: string | null;
  lines: string[];
  /** what this item has sent so far */
  sent: string;
  /** blocks this turn already drew to the end: never previewed again, the Chat has them from the file */
  done: string[];
  /** the block a Chat shows as drawn text, until its recorded text replaces it */
  pending: { anchor: string | null; text: string } | null;
  endedAt: number | null;
  next: number;
  reading: boolean;
}

/** Letters and digits only: drawn text (markdown rendered, lines wrapped) and its markdown compare on these. */
function lettersOf(text: string): string {
  return text.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
}

/**
 * The trailing assistant turn's recorded text part `drawn` is, when it is the turn's last part: a Chat shows that text
 * in place of its live text without drawing it twice. "stale" when the turn recorded something after it (the Chat takes
 * the block from its read then), and null when the block is not recorded yet.
 */
export function recordedBlock(turns: readonly ConversationTurn[], drawn: string): { text: string } | "stale" | null {
  const turn = turns.at(-1);
  if (turn?.role !== "assistant") return null;
  const tail = lettersOf(drawn).slice(-MATCH_LETTERS);
  if (tail === "") return null;
  for (let index = turn.parts.length - 1; index >= 0; index -= 1) {
    const part = turn.parts[index]!;
    if (part.kind !== "text" || !lettersOf(part.text).includes(tail)) continue;
    return index === turn.parts.length - 1 ? { text: part.text } : "stale";
  }
  return null;
}

/**
 * Reads the screen of each Claude pane a Chat has open, every CLAUDE_LIVE_TEXT_WORKING_MS while a turn runs and every
 * CLAUDE_LIVE_TEXT_IDLE_MS otherwise, and sends the block Claude is drawing as live text: the lines it added, or the
 * whole block under a new item when something above them changed.
 */
export class ClaudeLiveText {
  private readonly panes = new Map<string, PaneLiveText>();
  private timer: ReturnType<typeof setInterval> | undefined;
  private stopped = false;

  constructor(private readonly deps: {
    /** the panes to read now: Claude panes some Chat has open */
    wanted: () => Iterable<string>;
    /** no Chat follows any pane: the reading stops until kick() */
    idle: () => boolean;
    /** the pane's visible rows as text */
    read: (paneId: string) => Promise<string>;
    /** the pane's newest recorded turns, read now, or null */
    turns: (paneId: string) => readonly ConversationTurn[] | null;
    /** false when some Chat did not get the frame: the next read sends the whole block again */
    emit: (frame: Delta) => boolean;
    now?: () => number;
    tickMs?: number;
  }) {}

  /** Starts reading; it stops by itself once no Chat follows a pane. */
  kick(): void {
    if (this.stopped || this.timer !== undefined) return;
    this.timer = setInterval(() => this.tick(), this.deps.tickMs ?? 100);
    this.timer.unref?.();
    this.tick();
  }

  stop(): void {
    this.stopped = true;
    clearInterval(this.timer);
    this.timer = undefined;
    this.panes.clear();
  }

  private now(): number { return this.deps.now?.() ?? Date.now(); }

  /** One pass over the wanted panes. */
  tick(): void {
    if (this.deps.idle()) {
      clearInterval(this.timer);
      this.timer = undefined;
      this.panes.clear();
      return;
    }
    const wanted = new Set(this.deps.wanted());
    for (const paneId of this.panes.keys()) if (!wanted.has(paneId)) this.panes.delete(paneId);
    const now = this.now();
    for (const paneId of wanted) {
      const pane = this.stateOf(paneId);
      if (pane.reading || pane.next > now) continue;
      pane.reading = true;
      void this.deps.read(paneId).then((screen) => {
        if (this.panes.get(paneId) === pane) this.saw(paneId, readClaudeScreen(screen));
      }, () => {}).finally(() => {
        pane.reading = false;
      });
    }
  }

  private stateOf(paneId: string): PaneLiveText {
    let state = this.panes.get(paneId);
    if (state === undefined) {
      state = { item: null, anchor: null, lines: [], sent: "", done: [], pending: null, endedAt: null, next: 0, reading: false };
      this.panes.set(paneId, state);
    }
    return state;
  }

  /** What one read of `paneId`'s screen means for its live text. */
  saw(paneId: string, read: ClaudeScreenRead): void {
    const state = this.stateOf(paneId);
    const now = this.now();
    state.next = now + (read.working ? CLAUDE_LIVE_TEXT_WORKING_MS : CLAUDE_LIVE_TEXT_IDLE_MS);
    if (!read.working) {
      this.finishBlock(state);
      state.done = [];
      state.endedAt ??= now;
      // a reply the session file never took (Esc mid-sentence): its drawn text goes
      if (state.pending !== null && now - state.endedAt >= CLAUDE_LIVE_TEXT_CLEAR_MS
        && this.deps.emit({ type: "conversation-delta", pane_id: paneId, reset: true, kind: "text" })) state.pending = null;
      return;
    }
    state.endedAt = null;
    const reply = read.reply;
    if (reply === null) {
      this.finishBlock(state);
      return;
    }
    let lines: string[];
    if (reply.anchor !== null) {
      if (state.done.includes(reply.anchor)) return;
      if (reply.anchor !== state.anchor) {
        this.finishBlock(state);
        state.anchor = reply.anchor;
      }
      lines = reply.lines;
    } else {
      if (state.item === null && state.sent === "" && state.lines.length === 0) return;
      const grown = continueDrawnReply(state.lines, reply.lines);
      if (grown === null) return;
      lines = grown;
    }
    state.lines = lines;
    const text = drawnReplyText(lines);
    if (text === state.sent) return;
    let delta = text;
    if (state.item !== null && text.startsWith(state.sent)) delta = text.slice(state.sent.length);
    else state.item = `claude-screen-${randomUUID()}`;
    if (this.deps.emit({ type: "conversation-delta", pane_id: paneId, kind: "text", delta, item_id: state.item })) {
      state.sent = text;
      state.pending = { anchor: state.anchor, text };
    } else {
      // some Chat missed it: the whole block again, as a new item that replaces what that Chat has
      state.item = null;
      state.sent = "";
    }
  }

  /**
   * `paneId`'s session file changed, and the Chats are about to be told: the block they show as drawn text, once
   * recorded, goes to them as its recorded text first, so the read the news brings finds the same words.
   */
  recorded(paneId: string): void {
    const state = this.panes.get(paneId);
    const pending = state?.pending;
    if (state === undefined || pending == null) return;
    let turns: readonly ConversationTurn[] | null;
    try { turns = this.deps.turns(paneId); } catch { return; }
    if (turns === null) return;
    const block = recordedBlock(turns, pending.text);
    if (block === null) return;
    // the recorded text under a new item replaces the drawn one; a block the turn has gone past comes with the read
    this.deps.emit(block === "stale"
      ? { type: "conversation-delta", pane_id: paneId, reset: true, kind: "text" }
      : { type: "conversation-delta", pane_id: paneId, kind: "text", delta: block.text, item_id: `claude-recorded-${randomUUID()}` });
    state.pending = null;
    if (pending.anchor !== null && state.anchor === pending.anchor) this.finishBlock(state);
    else if (pending.anchor !== null && !state.done.includes(pending.anchor)) state.done.push(pending.anchor);
  }

  /** The block drawn so far is complete: its text comes from the session file, never from the screen again. */
  private finishBlock(state: PaneLiveText): void {
    if (state.anchor !== null && !state.done.includes(state.anchor)) {
      state.done.push(state.anchor);
      if (state.done.length > DONE_KEPT) state.done.shift();
    }
    state.anchor = null;
    state.item = null;
    state.lines = [];
    state.sent = "";
  }
}
