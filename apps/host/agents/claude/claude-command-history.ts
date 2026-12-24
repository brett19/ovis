import { basename } from "node:path";
import { closeSync, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { commandTerminals } from "./claude-command-ends.ts";
import { TranscriptBusyError, transcriptReader, type TranscriptFile } from "../../platform/transcript-reader.ts";

export interface CommandEnd { id: string; at: number; status: "completed" | "failed" | "cancelled"; call: string | null }
export interface HistoryVersion { id: string; size: number; mtimeMs: number }
export interface HistoryEvidence { version: HistoryVersion; through: number; complete: boolean; ends: HistoryEnd[] }
export type HistoryEnd = CommandEnd & { from: number; to: number; digest: bigint };

/** One check: the byte ranges it still hashes again, and the version it vouches for once they all match. */
interface CheckPass { parts: { from: number; to: number }[]; rotorNext: number | null; version: HistoryVersion; at: number; tick: number }

interface Entry {
  path: string;
  session: string;
  version: HistoryVersion;
  limit: number;
  offset: number;
  skipping: boolean;
  cutAt: number | null;
  spans: { end: number; digest: bigint }[];
  checked: HistoryVersion | null;
  checkedThrough: number;
  checkedFrom: number;
  checkedTick: number;
  check: CheckPass | null;
  /** Where the next sampled check's walk over the older bytes begins (CHECK_BYTES). */
  rotor: number;
  checkedAt: number;
  lastGrewAt: number;
  dirtySince: number;
  scanNext: boolean;
  checks: number;
  wanted: number;
  waiters: number;
  ends: HistoryEnd[];
  /** The commands the last caller had not seen end (claudeSubagentState's `needed`): their ends outlast MAX_ENDS. */
  needed: ReadonlySet<string>;
  queued: boolean;
  listeners: Set<() => void>;
  failures: number;
  retryAt: number;
  timer: ReturnType<typeof setTimeout> | null;
  turns: number;
  restarts: number;
  leasing: AbortController | null;
}

const MAX_SESSIONS = 16;
const MAX_ENDS = 5000;
const CHUNK = 1024 * 1024;
const SLICE_MS = 4;
/**
 * A read that has not answered this long after its lease began is given up for now
 * (TranscriptBusyError) and tried again a second later. Its wait for the lease is not counted: an
 * image lookup of the same transcript holds it for as long as the lookup takes (seconds on a
 * network home), and a read given up behind it would only wait behind it again.
 */
const READ_MS = 10_000;
const CHECK_INTERVAL_MS = 5000;
/**
 * Claude only appends to its transcript. A check of a long one hashes again the last CHUNK it scanned, where an
 * unfinished or rewritten write lands, and only this much of the older bytes, a further part on each check: a full
 * pass of a 6.7 GB transcript every CHECK_INTERVAL_MS read 1.3 GB/s on the event loop and slowed every send and
 * conversation update of that server. A rewrite of older bytes is still found, once the walk reaches them. A
 * transcript this short, and an explicit wait (Chat Tasks), is checked whole every time.
 */
export const CHECK_BYTES = 32 * 1024 * 1024;
/**
 * Maximum delay before a background full prefix verification runs after append-only growth (#5607).
 * Growth that goes quiet verifies after CHECK_INTERVAL_MS (5 s); continuous appends still verify the
 * prefix within MAX_UNVERIFIED_MS (15 s) so a mid-file rewrite cannot stay hidden indefinitely.
 */
const MAX_UNVERIFIED_MS = 15_000;
/**
 * A same-size rewrite within one filesystem timestamp tick keeps the version (on Windows it often
 * does: two writes a millisecond apart share mtime and ctime). A check vouches for a version it saw
 * without reading again only when it began at least this long after that version's mtime.
 */
const RACY_MS = 3000;
const RETRY_MAX_MS = 30_000;
const MAX_FAILURES = 5;
const NEWLINE = Buffer.from("\n");
const MARKERS = ["<task-notification>", '"task_id"', '"shell_id"'].map((marker) => Buffer.from(marker));

const entries = new Map<string, Entry>();
const queue: Entry[] = [];
let draining = false;
let slices = 0;
const running = new Set<string>();
const idle = new Set<() => void>();
let generation = 0;
let cancel = new AbortController();
let holders = 0;
let buffer: Buffer | null = null;

export function historyVersion(path: string): HistoryVersion | null {
  try {
    const stat = lstatSync(path);
    return stat.isFile() ? { id: `${stat.dev}:${stat.ino}`, size: stat.size, mtimeMs: stat.mtimeMs } : null;
  } catch { return null; }
}
export function sameHistory(older: HistoryVersion, newer: HistoryVersion): boolean {
  return older.id === newer.id && newer.size >= older.size && (newer.size !== older.size || newer.mtimeMs === older.mtimeMs);
}
const sameVersion = (a: HistoryVersion, b: HistoryVersion): boolean => a.id === b.id && a.size === b.size && a.mtimeMs === b.mtimeMs;
const checkedNow = (entry: Entry): boolean => entry.checked !== null && sameVersion(entry.checked, entry.version)
  && entry.checkedFrom - entry.checked.mtimeMs >= RACY_MS && Date.now() >= entry.checkedFrom;

export function commandHistory(path: string, limit: number, schedule = true, needed?: ReadonlySet<string>, since = Infinity): HistoryEvidence | null {
  const version = historyVersion(path);
  if (version === null) return null;
  let entry = entries.get(path);
  if (entry && !sameHistory(entry.version, version)) { discard(entry); entry = undefined; }
  if (entry) entries.delete(path);
  else {
    if (entries.size >= MAX_SESSIONS) {
      const old = [...entries.values()].find((value) => value.listeners.size === 0);
      if (!old) return null;
      discard(old);
    }
    entry = {
      path, session: basename(path, ".jsonl"), version, limit, offset: 0, skipping: false, cutAt: null, spans: [], checked: null, checkedThrough: 0, checkedFrom: -Infinity, checkedTick: -Infinity, check: null, rotor: 0,
      checkedAt: -Infinity, lastGrewAt: -Infinity, dirtySince: -Infinity, scanNext: false, checks: 0, wanted: 0, waiters: 0, ends: [], needed: new Set(), queued: false, listeners: new Set(), failures: 0, retryAt: 0, timer: null, turns: 0, restarts: 0, leasing: null,
    };
  }
  entries.set(path, entry);
  if (version.size > entry.version.size) {
    const now = Date.now();
    entry.lastGrewAt = now;
    if (entry.dirtySince === -Infinity) entry.dirtySince = now;
    if (schedule && entry.timer !== null) { clearTimeout(entry.timer); entry.timer = null; }
  }
  entry.version = version;
  entry.limit = Math.max(entry.limit, limit);
  if (needed !== undefined) entry.needed = needed;
  const found = evidence(entry, limit, needed, since);
  if (schedule) enqueue(entry);
  return found;
}

function evidence(entry: Entry, limit: number, needed: ReadonlySet<string> | undefined, since: number): HistoryEvidence {
  const wanted = needed === undefined ? entry.ends : entry.ends.filter((end) => needed.has(end.id));
  const checked = entry.checked !== null && entry.checkedThrough >= entry.offset;
  // a rewrite that also grew the transcript passes sameHistory, and a same-size one within a
  // timestamp tick keeps the version: only a check of the bytes as they are now vouches for an end,
  // of them all at this version (once its tick was past, or for the request it was begun after) or
  // of the end's own line
  const vouched = checked && sameVersion(entry.checked!, entry.version) && (checkedNow(entry) || entry.checkedTick > since);
  const told = vouched ? wanted : vouchLines(entry.path, entry.version.id, wanted);
  if (told === "rewritten") {
    restart(entry);
    notify(entry);
    return { version: entry.version, through: 0, complete: false, ends: [] };
  }
  const complete = entry.failures >= MAX_FAILURES || (entry.offset >= limit && checked && told !== null && told.length === wanted.length);
  return { version: entry.version, through: entry.offset, complete, ends: told ?? [] };
}

const VOUCH_GAP = 4 * 1024;

export function vouchedEnds(path: string, id: string, ends: HistoryEnd[]): HistoryEnd[] | null {
  const told = vouchLines(path, id, ends);
  return Array.isArray(told) && told.length === ends.length ? told : null;
}

function vouchLines(path: string, id: string, ends: HistoryEnd[]): HistoryEnd[] | "rewritten" | null {
  if (ends.length === 0) return ends;
  const byLine = new Map<number, HistoryEnd>();
  for (const end of ends) byLine.set(end.from, end);
  const ordered = [...byLine.values()].sort((a, b) => a.from - b.from);
  const runs: { from: number; to: number; lines: HistoryEnd[] }[] = [];
  for (const line of ordered) {
    const run = runs.at(-1);
    const joins = run !== undefined && line.from - run.to <= VOUCH_GAP && line.to - run.from <= CHUNK;
    if (joins) { run.to = line.to; run.lines.push(line); } else runs.push({ from: line.from, to: line.to, lines: [line] });
  }
  let fd: number | null = null;
  try {
    fd = openSync(path, "r");
    const before = fstatSync(fd);
    if (`${before.dev}:${before.ino}` !== id) return null;
    buffer ??= Buffer.allocUnsafe(CHUNK);
    let rewritten = false;
    for (const run of runs) {
      const length = run.to - run.from;
      const target = length <= CHUNK ? buffer : Buffer.allocUnsafe(length);
      let got = 0;
      while (got < length) {
        const n = readSync(fd, target, got, length - got, run.from + got);
        if (n === 0) break;
        got += n;
      }
      for (const line of run.lines) {
        rewritten = line.to - run.from > got || BigInt(Bun.hash.xxHash3(target.subarray(line.from - run.from, line.to - run.from))) !== line.digest;
        if (rewritten) break;
      }
      if (rewritten) break;
    }
    const after = fstatSync(fd);
    const now = historyVersion(path);
    if (after.size !== before.size || after.mtimeMs !== before.mtimeMs || now === null || now.id !== id || now.size !== before.size || now.mtimeMs !== before.mtimeMs) return null;
    if (rewritten) return "rewritten";
    return ends;
  } catch { return null; } finally { if (fd !== null) closeSync(fd); }
}

export function watchCommandHistory(path: string, changed: () => void): (() => void) | null {
  const entry = entries.get(path);
  if (!entry) return null;
  entry.listeners.add(changed);
  enqueue(entry);
  return () => unlisten(entry, changed);
}

function unlisten(entry: Entry, listener: () => void): void {
  entry.listeners.delete(listener);
  if (entry.listeners.size > 0) return;
  if (entry.queued) { queue.splice(queue.indexOf(entry), 1); entry.queued = false; }
  if (entry.timer !== null) { clearTimeout(entry.timer); entry.timer = null; }
}

export async function waitCommandHistory(path: string, limit: number, ms = 10_000, signal?: AbortSignal): Promise<HistoryEvidence | null> {
  const deadline = Date.now() + ms;
  const since = performance.now();
  const epoch = generation;
  for (;;) {
    if (signal?.aborted || Date.now() >= deadline) return commandHistory(path, limit, false, undefined, since);
    const found = commandHistory(path, limit, false, undefined, since);
    const entry = entries.get(path);
    if (found === null || entry === undefined) return found;
    // a check begun before this request may have read the bytes before a rewrite: it waits for one begun after
    entry.wanted = entry.checks + 1;
    entry.waiters++;
    enqueue(entry);
    const again = !entry.queued ? false : await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => finish(false), Math.max(0, deadline - Date.now()));
      const abort = () => finish(false);
      const changed = () => {
        if (generation !== epoch) finish(false);
        else if (entries.get(path) !== entry) finish(true);
        else if (!entry.queued) finish(false);
      };
      function finish(replaced: boolean) {
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        unlisten(entry!, changed);
        resolve(replaced);
      }
      signal?.addEventListener("abort", abort, { once: true });
      entry.listeners.add(changed);
    });
    entry.waiters--;
    if (generation !== epoch) return null;
    if (!again) return commandHistory(path, limit, false, undefined, since);
    limit = Math.min(limit, historyVersion(path)?.size ?? limit);
  }
}

function discard(entry: Entry): void {
  if (entries.get(entry.path) === entry) entries.delete(entry.path);
  if (entry.queued) { queue.splice(queue.indexOf(entry), 1); entry.queued = false; }
  if (entry.timer !== null) { clearTimeout(entry.timer); entry.timer = null; }
  entry.leasing?.abort();
  entry.leasing = null;
  notify(entry);
}

function due(entry: Entry, now: number): "scan" | "check" | number | null {
  if (entry.failures >= MAX_FAILURES) return null;
  if (now < entry.retryAt) return entry.retryAt;
  if (entry.check !== null) return "check";
  // Explicit waiters scan only up to their requested limit so concurrent appends cannot starve prefix verification.
  const target = entry.waiters > 0 ? entry.limit : Math.max(entry.limit, entry.version.size);
  if (entry.offset < target && (entry.cutAt === null || entry.version.size > entry.cutAt)) {
    // A watcher's scan chases an end that can grow on every read: what it has scanned is checked first once it
    // has gone unverified for MAX_UNVERIFIED_MS, or appends arriving faster than the scan would hold it off for good.
    if (entry.waiters > 0 || entry.scanNext) return "scan";
    const doubtful = (entry.cutAt !== null && entry.offset < entry.cutAt) || (entry.checked !== null && entry.checkedFrom - entry.checked.mtimeMs < RACY_MS);
    const dirtyAt = entry.dirtySince > now ? now : entry.dirtySince;
    const overdue = entry.spans.length > 0 && dirtyAt !== -Infinity && now >= Math.max(entry.checkedAt + CHECK_INTERVAL_MS, dirtyAt + (doubtful ? CHECK_INTERVAL_MS : MAX_UNVERIFIED_MS));
    return overdue ? "check" : "scan";
  }
  if (entry.checked !== null && entry.checkedThrough >= entry.offset && sameVersion(entry.checked, entry.version)) {
    if (checkedNow(entry)) return null;
    // checked within the version's tick: checked once more when the tick is past, for every waiter and
    // watcher alike (until then each answer reads its ends' lines again, evidence), a watcher's not
    // sooner than the interval; never later than the interval: an mtime far ahead of the clock would
    // otherwise hold it back for good
    const waited = entry.waiters > 0 && entry.checks < entry.wanted;
    const tickPast = entry.checked.mtimeMs + RACY_MS;
    const at = Math.min(waited ? tickPast : Math.max(entry.checkedAt + CHECK_INTERVAL_MS, tickPast), Math.max(entry.checkedAt, entry.checkedFrom) + CHECK_INTERVAL_MS);
    return now >= at ? "check" : at;
  }
  if (entry.checked === null || entry.checkedThrough < entry.offset || (entry.waiters > 0 && entry.checks < entry.wanted)) return "check";
  if (entry.checkedFrom - entry.checked.mtimeMs < RACY_MS || now < entry.checkedFrom || (entry.cutAt !== null && entry.offset < entry.version.size)) {
    const at = Math.max(entry.checkedAt, entry.checkedFrom) + CHECK_INTERVAL_MS;
    return now >= at ? "check" : at;
  }
  const grewAt = entry.lastGrewAt > now ? now : entry.lastGrewAt;
  const dirtyAt = entry.dirtySince === -Infinity || entry.dirtySince > now ? grewAt : entry.dirtySince;
  const at = Math.max(entry.checkedAt + CHECK_INTERVAL_MS, Math.min(grewAt + CHECK_INTERVAL_MS, dirtyAt + MAX_UNVERIFIED_MS));
  return now >= at ? "check" : at;
}

function enqueue(entry: Entry): void {
  if (entry.queued) return;
  const work = due(entry, Date.now());
  if (typeof work === "number") later(entry, work);
  if (work !== "scan" && work !== "check") return;
  if (entry.timer !== null) { clearTimeout(entry.timer); entry.timer = null; }
  entry.queued = true;
  queue.push(entry);
  pump();
}

function later(entry: Entry, at: number): void {
  if (entry.timer !== null || entry.listeners.size === 0) return;
  entry.timer = setTimeout(() => {
    entry.timer = null;
    if (entries.get(entry.path) === entry) enqueue(entry);
  }, Math.max(0, at - Date.now()));
  entry.timer.unref?.();
}

const STALL_MS = 50;

const runnable = (entry: Entry): boolean => !running.has(entry.path);

function pump(): void {
  if (draining || slices >= transcriptReader.capacity || !queue.some(runnable)) return;
  draining = true;
  setImmediate(() => void drain().finally(() => { draining = false; pump(); settle(); }));
}

function settle(): void {
  if (draining || slices > 0) return;
  for (const resolve of idle) resolve();
  idle.clear();
}

/**
 * The first session waiting that can have a slice, taken off the queue. Only the drain takes one:
 * a session taken off it before its slice starts would answer its waiter at once.
 */
function next(): Entry | undefined {
  if (slices >= transcriptReader.capacity) return undefined;
  const index = queue.findIndex(runnable);
  if (index < 0) return undefined;
  const [entry] = queue.splice(index, 1);
  entry!.queued = false;
  return entry;
}

async function drain(): Promise<void> {
  for (let entry = next(); entry !== undefined; entry = next()) {
    const path = entry.path;
    running.add(path);
    slices++;
    let done = false;
    const slice = step(entry).finally(() => { done = true; running.delete(path); slices--; pump(); settle(); });
    for (let seen = entry.turns; !done; seen = entry.turns) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([slice, new Promise<void>((resolve) => { timer = setTimeout(resolve, STALL_MS); })]);
      clearTimeout(timer);
      if (!done && entry.turns === seen && slices < transcriptReader.capacity && queue.some(runnable)) break;
    }
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

async function step(entry: Entry): Promise<void> {
  if (entries.get(entry.path) !== entry) return;
  const before = entry.ends.length;
  let restarted = false;
  let known = entry.version;
  const leasing = new AbortController();
  entry.leasing = leasing;
  const signal = AbortSignal.any([cancel.signal, leasing.signal]);
  const began = performance.now();
  try {
    await transcriptReader.read(entry.path, async (file) => {
      if (entry.leasing === leasing) entry.leasing = null;
      const held = file.deadline - READ_MS / 2;
      let stop = (file.waited() ? performance.now() : began) + SLICE_MS;
      let rest: { from: number; to: number; bytes: Buffer; version: HistoryVersion } | null = null;
      for (let now = file.initial; ;) {
        if (entries.get(entry.path) !== entry) return;
        if (!seen(entry, known, now)) return;
        const work = due(entry, Date.now());
        let after: HistoryVersion | null = null;
        if (work === "scan") {
          const restarts = entry.restarts;
          if (entry.offset === 0 && entry.spans.length === 0) {
            entry.checked = now;
            entry.checkedThrough = 0;
            entry.checkedFrom = Date.now();
            entry.checkedAt = entry.checkedFrom;
            entry.checkedTick = performance.now();
          }
          const extendsChecked = entry.checked !== null && sameVersion(entry.checked, now) && entry.checkedThrough === entry.offset;
          const extendsAppended = !extendsChecked && entry.checked !== null && sameHistory(entry.checked, now) && entry.checkedThrough === entry.offset;
          const end = Math.max(entry.limit, entry.version.size);
          let bytes: Buffer;
          if (rest !== null && rest.version === now && entry.offset > rest.from && entry.offset < rest.to) {
            bytes = rest.bytes.subarray(entry.offset - rest.from, rest.to - rest.from);
            after = now;
          } else {
            const position = entry.offset;
            bytes = await file.window(position, Math.min(CHUNK, end - position));
            known = entry.version;
            // the next window, from the last whole line of this one, is read while the stat is on its
            // way and this one is taken in. Not when nobody listens: the read ends with this slice, and
            // a read ahead left over holds up its close.
            const last = bytes.lastIndexOf(10);
            const linesEnd = position + last + 1;
            if (last >= 0 && position + bytes.length < end && entry.listeners.size > 0) file.ahead(linesEnd, Math.min(CHUNK, end - linesEnd));
            after = await file.stat();
            if (entries.get(entry.path) !== entry) return;
            rest = last >= 0 ? { from: position, to: linesEnd, bytes, version: after } : null;
          }
          const arrived = performance.now();
          if (entry.restarts !== restarts) {
            rest = null;
          } else {
            scan(entry, bytes, arrived < stop || !file.waited() ? stop : arrived + SLICE_MS);
            if ((extendsChecked || extendsAppended) && sameVersion(after, now)) entry.checkedThrough = entry.offset;
          }
        } else if (work === "check") {
          rest = null;
          if (!await check(entry, file, now, stop)) { restart(entry); restarted = true; }
        } else break;
        if (performance.now() >= stop) {
          if (Date.now() >= held || entry.listeners.size === 0 || queue.some((other) => other !== entry && runnable(other))
            || transcriptReader.size().waiting > 0 || restarted || (entry.ends.length !== before && entry.listeners.size > entry.waiters)) break;
          // nobody else waits: the event loop has its turn, and the read goes on with the transcript
          // still open (an open and its check cost several round trips on remote storage). Two
          // immediates: one set while an I/O callback runs comes before the timers already due, so
          // with one, a slice that needs no read (the rest of a window) could follow this one first
          entry.turns++;
          await new Promise<void>((resolve) => setImmediate(() => setImmediate(resolve)));
          stop = performance.now() + SLICE_MS;
        }
        if (after === null) { known = entry.version; after = await file.stat(); }
        now = after;
      }
    }, { budget: READ_MS, signal });
    if (entries.get(entry.path) !== entry) return;
    entry.failures = 0;
    entry.retryAt = 0;
  } catch (error) {
    if (entries.get(entry.path) !== entry) return;
    const named = historyVersion(entry.path);
    if (named !== null && !sameHistory(entry.version, named)) { discard(entry); return; }
    if (!(error instanceof TranscriptBusyError)) entry.failures++;
    entry.retryAt = Date.now() + Math.min(RETRY_MAX_MS, 1000 * 2 ** (Math.max(1, entry.failures) - 1));
  } finally {
    if (entry.leasing === leasing) entry.leasing = null;
  }
  if (entries.get(entry.path) !== entry) return;
  const work = due(entry, Date.now());
  if (!entry.queued && (work === "scan" || work === "check") && entry.listeners.size > 0) { entry.queued = true; queue.push(entry); }
  else if (!entry.queued && typeof work === "number") later(entry, work);
  if (restarted || entry.ends.length !== before || !entry.queued) notify(entry);
}

function seen(entry: Entry, known: HistoryVersion, now: HistoryVersion): boolean {
  if (sameHistory(known, now) && (sameHistory(entry.version, now) || sameHistory(now, entry.version))) {
    if (sameHistory(entry.version, now)) {
      if (now.size > entry.version.size) {
        const at = Date.now();
        entry.lastGrewAt = at;
        if (entry.dirtySince === -Infinity) entry.dirtySince = at;
      }
      entry.version = now;
    }
    return true;
  }
  discard(entry);
  return false;
}

function notify(entry: Entry): void {
  for (const listener of [...entry.listeners]) queueMicrotask(() => { if (entry.listeners.has(listener)) listener(); });
}

function restart(entry: Entry): void {
  entry.offset = 0;
  entry.skipping = false;
  entry.cutAt = null;
  entry.spans = [];
  entry.scanNext = false;
  entry.checked = null;
  entry.checkedThrough = 0;
  entry.checkedFrom = -Infinity;
  entry.checkedTick = -Infinity;
  entry.check = null;
  entry.rotor = 0;
  entry.lastGrewAt = -Infinity;
  entry.dirtySince = -Infinity;
  entry.ends = [];
  entry.restarts++;
}

function scan(entry: Entry, bytes: Buffer, stop: number): void {
  entry.scanNext = false;
  entry.cutAt = null;
  let from = 0;
  if (entry.skipping) {
    const newline = bytes.indexOf(10);
    from = newline < 0 ? bytes.length : newline + 1;
    entry.skipping = newline < 0;
  }
  let to = from;
  if (!entry.skipping) {
    const last = bytes.lastIndexOf(10);
    if (last >= from) to = last + 1;
    else if (from === 0 && bytes.length === CHUNK) { to = CHUNK; entry.skipping = true; }
  }
  const read = terminals(entry, bytes, from, to, stop);
  trimEnds(entry);
  if (read === to && entry.offset + bytes.length >= entry.version.size) entry.cutAt = entry.version.size;
  to = read;
  if (to === 0) return;
  entry.spans.push({ end: entry.offset + to, digest: BigInt(Bun.hash.xxHash3(bytes.subarray(0, to))) });
  entry.offset += to;
}

function trimEnds(entry: Entry): void {
  if (entry.ends.length <= MAX_ENDS) return;
  const prefix: HistoryEnd[] = [];
  const tail: HistoryEnd[] = [];
  for (const end of entry.ends) {
    if (end.to <= entry.limit) prefix.push(end);
    else tail.push(end);
  }
  entry.ends = [...newest(prefix, entry.needed), ...newest(tail, entry.needed)];
}

/**
 * The last MAX_ENDS of `ends`, and the end of any command still asked for wherever it lies: a session that ran thousands
 * of background commands (one Claude with many subagents) would otherwise lose the end of a long-running one, which then
 * counted as running for good.
 */
function newest(ends: HistoryEnd[], needed: ReadonlySet<string>): HistoryEnd[] {
  if (ends.length <= MAX_ENDS) return ends;
  const cut = ends.length - MAX_ENDS;
  return ends.filter((end, at) => at >= cut || needed.has(end.id));
}

function terminals(entry: Entry, bytes: Buffer, from: number, to: number, stop: number): number {
  const next = MARKERS.map((marker) => bytes.indexOf(marker, from));
  for (;;) {
    let hit = -1;
    for (const at of next) if (at >= 0 && at < to && (hit < 0 || at < hit)) hit = at;
    if (hit < 0) return to;
    const start = bytes.lastIndexOf(10, hit) + 1;
    const end = bytes.indexOf(10, hit);
    const lead = entry.offset + start > 0 ? 1 : 0;
    const line = start >= lead ? bytes.subarray(start - lead, end + 1) : Buffer.concat([NEWLINE, bytes.subarray(start, end + 1)]);
    const digest = BigInt(Bun.hash.xxHash3(line));
    for (const terminal of commandTerminals(bytes.toString("utf8", start, end), entry.session)) entry.ends.push({ ...terminal, from: entry.offset + start - lead, to: entry.offset + end + 1, digest });
    for (let index = 0; index < next.length; index++) if (next[index]! >= 0 && next[index]! <= end) next[index] = bytes.indexOf(MARKERS[index]!, end + 1);
    if (performance.now() >= stop) return end + 1;
  }
}

/** The first span that holds bytes at or past `at`. */
function spanAt(entry: Entry, at: number): number {
  let low = 0, high = entry.spans.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (entry.spans[mid]!.end > at) high = mid; else low = mid + 1;
  }
  return low;
}
const spanStart = (entry: Entry, index: number): number => index === 0 ? 0 : entry.spans[index - 1]!.end;

function checkPass(entry: Entry, now: HistoryVersion): CheckPass {
  const at = Date.now();
  const pass = { version: now, at, tick: performance.now() };
  if (entry.waiters > 0 || entry.offset <= CHECK_BYTES) return { ...pass, parts: [{ from: 0, to: Infinity }], rotorNext: null };
  const tail = Math.max(0, entry.offset - CHUNK);
  const from = entry.rotor < tail ? entry.rotor : 0;
  const to = Math.min(from + CHECK_BYTES, tail);
  return { ...pass, parts: [{ from, to }, { from: tail, to: Infinity }], rotorNext: to };
}

/** The spans one read of a check takes from `first`: up to CHUNK of them, none that begins at or past `to`. */
function batchFrom(entry: Entry, first: number, to: number): number {
  const start = spanStart(entry, first);
  let last = first;
  while (last + 1 < entry.spans.length && entry.spans[last + 1]!.end - start <= CHUNK && entry.spans[last]!.end < to) last++;
  return last;
}

async function check(entry: Entry, file: TranscriptFile, now: HistoryVersion, stop: number): Promise<boolean> {
  if (entry.check === null) { entry.check = checkPass(entry, now); entry.checkedAt = entry.check.at; entry.checks++; }
  const pass = entry.check;
  while (pass.parts.length > 0) {
    const part = pass.parts[0]!;
    const first = spanAt(entry, part.from);
    if (first >= entry.spans.length || spanStart(entry, first) >= part.to) { pass.parts.shift(); continue; }
    const start = spanStart(entry, first);
    const last = batchFrom(entry, first, part.to);
    const batchEnd = entry.spans[last]!.end;
    const bytes = await file.window(start, batchEnd - start);
    if (entry.check !== pass) return true;
    if (last + 1 < entry.spans.length && batchEnd < part.to && entry.listeners.size > 0) {
      file.ahead(batchEnd, entry.spans[batchFrom(entry, last + 1, part.to)]!.end - batchEnd);
    }
    if (bytes.length !== batchEnd - start) return false;
    let cursor = start;
    for (let index = first; index <= last; index++) {
      const span = entry.spans[index]!;
      if (BigInt(Bun.hash.xxHash3(bytes.subarray(cursor - start, span.end - start))) !== span.digest) return false;
      cursor = span.end;
    }
    if (last > first) entry.spans.splice(first, last - first + 1, { end: batchEnd, digest: BigInt(Bun.hash.xxHash3(bytes)) });
    part.from = batchEnd;
    if (performance.now() >= stop) break;
  }
  if (pass.parts.length === 0) {
    entry.check = null;
    if (pass.rotorNext !== null) entry.rotor = pass.rotorNext;
    entry.checked = pass.version;
    entry.checkedThrough = entry.offset;
    entry.checkedFrom = pass.at;
    entry.checkedTick = pass.tick;
    entry.scanNext = entry.offset < entry.version.size;
    entry.dirtySince = sameVersion(pass.version, entry.version) ? -Infinity : Date.now();
  }
  return true;
}

export function resetCommandHistory(): void {
  generation++;
  cancel.abort();
  cancel = new AbortController();
  for (const entry of [...entries.values()]) discard(entry);
  queue.length = 0;
}
export function holdCommandHistory(): () => void {
  holders++;
  let released = false;
  return () => { if (!released) { released = true; if (--holders === 0) resetCommandHistory(); } };
}
export function commandHistorySize(): { waiting: number; sessions: number; draining: boolean; timers: number } {
  return { waiting: queue.length, sessions: entries.size, draining: draining || slices > 0, timers: [...entries.values()].filter((entry) => entry.timer !== null).length };
}
export function commandHistorySettled(): Promise<void> {
  return draining || slices > 0 ? new Promise((resolve) => idle.add(resolve)) : Promise.resolve();
}
