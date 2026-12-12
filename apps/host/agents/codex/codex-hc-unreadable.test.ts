/**
 * A Codex the runtime cannot read (#6551): Codex 0.177 makes itself non-dumpable when it sees hc's resume token
 * (OSC7577_TOKEN), so hc reports no foreground for its pane and its environment and descriptors cannot be read.
 * Facts recorded on hc 0.1.23 with Codex 0.177.3: fixtures/codex-hc-unreadable-0.177.3.json.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { processEnviron } from "../../platform/process-env.ts";
import { paneTranscript } from "../../panes/transcript-paths.ts";
import { lockedCodexHome, ttyForegroundCodex } from "./codex-unreadable.ts";
import type { SessionSnapshot } from "../../../../packages/protocol/protocol.ts";

interface RecordedProcess { pid: number; stat: { comm: string; state: string; ppid: number; pgrp: number; session: number; tty_nr: number; tpgid: number }; cmdline: string[]; children?: number[] }
interface RecordedLock { kind: string; mode: string; file: string; start: string; end: string }
const recorded = JSON.parse(readFileSync(join(import.meta.dir, "../../fixtures/codex-hc-unreadable-0.177.3.json"), "utf8")) as {
  resumed: { processInfo: unknown; shell: RecordedProcess; tui: RecordedProcess; tuiLocks: RecordedLock[] };
  ownStoreWithAppServer: { shell: RecordedProcess; tui: RecordedProcess; appServers: RecordedProcess[]; tuiLocks: RecordedLock[] };
  screen: { text: string };
  rollouts: { w80: string; wpane: string };
};

let root: string;
let home: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "ovis-codex-hc-"));
  home = join(root, "codex");
  mkdirSync(home, { recursive: true });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

/** The recorded processes as procfs shows them, under `proc`. */
function writeProc(proc: string, processes: RecordedProcess[]) {
  for (const { pid, stat, cmdline, children = [] } of processes) {
    mkdirSync(join(proc, String(pid), "task", String(pid)), { recursive: true });
    writeFileSync(join(proc, String(pid), "stat"), `${pid} (${stat.comm}) ${stat.state} ${stat.ppid} ${stat.pgrp} ${stat.session} ${stat.tty_nr} ${stat.tpgid} 4194560 0 0 0 0 0 0 0 0 20 0 1 0 1\n`);
    writeFileSync(join(proc, String(pid), "cmdline"), cmdline.join("\0"));
    writeFileSync(join(proc, String(pid), "task", String(pid), "children"), children.map((child) => `${child} `).join(""));
  }
}

describe("the Codex in front of a pane's shell, from the kernel", () => {
  it("is the tty's foreground group below the shell, not the app server it started in a session of its own", () => {
    const { shell, tui, appServers } = recorded.ownStoreWithAppServer;
    const proc = join(root, "proc");
    writeProc(proc, [{ ...shell, children: [tui.pid] }, { ...tui, children: appServers.map(({ pid }) => pid) }, ...appServers]);
    expect(ttyForegroundCodex(shell.pid, proc)).toEqual([{ pid: tui.pid, argv: tui.cmdline.slice(0, -1) }]);
  });

  it("keeps a resumed Codex's arguments", () => {
    const { shell, tui } = recorded.resumed;
    const proc = join(root, "proc");
    writeProc(proc, [{ ...shell, children: [tui.pid] }, tui]);
    expect(ttyForegroundCodex(shell.pid, proc)).toEqual([{ pid: tui.pid, argv: tui.cmdline.slice(0, -1) }]);
    expect(tui.cmdline.slice(1, -1)).toEqual(["resume", "--last"]);
  });
});

describe("the store a Codex holds locked", () => {
  /** A store with the database files the recorded locks name, and the lock table naming them for `pid`. */
  function lockTable(pid: number, locks: RecordedLock[], stores: Record<string, string>): string {
    for (const store of Object.values(stores)) mkdirSync(store, { recursive: true });
    return locks.map((lock, at) => {
      const [folder, file] = lock.file.split("/") as [string, string];
      const path = join(stores[folder]!, file);
      writeFileSync(path, "", { flag: "a" });
      const { dev, ino } = statSync(path, { bigint: true });
      const major = ((dev >> 8n) & 0xfffn) | ((dev >> 32n) & ~0xfffn);
      const minor = (dev & 0xffn) | ((dev >> 12n) & ~0xffn);
      return `${at + 1}: ${lock.kind}  ADVISORY  ${lock.mode} ${pid} ${major.toString(16).padStart(2, "0")}:${minor.toString(16).padStart(2, "0")}:${ino} ${lock.start} ${lock.end}`;
    }).join("\n");
  }

  it("is the one of its stores whose database its locks name", () => {
    const { tui, tuiLocks } = recorded.resumed;
    const other = join(root, "other");
    const table = lockTable(tui.pid, tuiLocks, { ".codex": home, ".codex-alt": other });
    expect(lockedCodexHome(tui.pid, [other, home], () => table)).toBe(home);
  });

  it("is the store an app server named, for a Codex started with a CODEX_HOME of its own", () => {
    const { tui, tuiLocks } = recorded.ownStoreWithAppServer;
    const alt = join(root, "alt");
    const table = lockTable(tui.pid, tuiLocks, { ".codex-alt": alt });
    mkdirSync(home, { recursive: true });
    expect(lockedCodexHome(tui.pid, [home, alt], () => table)).toBe(alt);
    expect(lockedCodexHome(tui.pid, [home], () => table)).toBeNull();
  });

  it("is none for another process's locks, or for two stores", () => {
    const { tui, tuiLocks } = recorded.resumed;
    const alt = join(root, "alt");
    const both = [lockTable(tui.pid, tuiLocks, { ".codex": home }), lockTable(tui.pid, tuiLocks, { ".codex": alt })].join("\n");
    expect(lockedCodexHome(tui.pid + 1, [home], () => both)).toBeNull();
    expect(lockedCodexHome(tui.pid, [home, alt], () => both)).toBeNull();
  });
});

/**
 * hc's pane as recorded: an interactive shell in a terminal, `pane.process_info` naming the shell and nothing in front.
 * The stand-in Codex holds the lock the recorded Codex's SQLite holds on its store (a POSIX read lock on state_5.sqlite
 * over SQLite's shared range) and then makes itself non-dumpable, as Codex
 * 0.177 does when it sees OSC7577_TOKEN; it can also start an app server of its store in a session of its own.
 */
describe.skipIf(process.platform !== "linux" || process.getuid?.() === 0)("a pane whose Codex hc cannot read (#6551)", () => {
  const standIn = `
    import { openSync } from "node:fs";
    import { dlopen, FFIType, ptr } from "bun:ffi";
    const [store, server] = process.argv.slice(2);
    const { symbols } = dlopen("libc.so.6", {
      fcntl: { args: [FFIType.i32, FFIType.i32, FFIType.ptr], returns: FFIType.i32 },
      prctl: { args: [FFIType.i32, FFIType.u64, FFIType.u64, FFIType.u64, FFIType.u64], returns: FFIType.i32 },
    });
    // struct flock: F_RDLCK from SEEK_SET, SQLite's shared range (1073741826, 510 bytes)
    const flock = Buffer.alloc(32);
    flock.writeBigInt64LE(1073741826n, 8);
    flock.writeBigInt64LE(510n, 16);
    if (symbols.fcntl(openSync(store + "/state_5.sqlite", "r"), 6, ptr(flock)) !== 0) throw new Error("F_SETLK");
    if (server) {
      const child = Bun.spawn(["setsid", "/bin/bash", "-c", 'exec -a "$0" "$1" -e "process.stdout.write(String(1)); setInterval(() => {}, 1 << 30)" app-server --listen unix://', server + "/codex", process.execPath],
        { env: { ...process.env, CODEX_HOME: store }, stdin: "ignore", stdout: "pipe", stderr: "ignore" });
      console.log("SERVER " + child.pid);
      // its first output comes from the server itself, after the exec that names it
      await child.stdout.getReader().read();
    }
    if (symbols.prctl(4, 0, 0, 0, 0) !== 0) throw new Error("PR_SET_DUMPABLE");
    console.log("READY");
    setInterval(() => {}, 1 << 30);
  `;
  let started: number[];
  let listener: ReturnType<typeof Bun.listen>;
  let shellPid: number;
  let screen: string;
  const before = { socket: process.env["HERDR_SOCKET"], home: process.env["CODEX_HOME"] };

  beforeEach(() => {
    started = [];
    screen = recorded.screen.text;
    writeFileSync(join(root, "stand-in.ts"), standIn);
    const socket = join(root, "herdr.sock");
    process.env["HERDR_SOCKET"] = socket;
    process.env["CODEX_HOME"] = home;
    listener = Bun.listen<{ buffer: string }>({
      unix: socket,
      socket: {
        open(client) { client.data = { buffer: "" }; },
        data(client, chunk) {
          client.data.buffer += chunk.toString();
          if (!client.data.buffer.includes("\n")) return;
          const { id, method } = JSON.parse(client.data.buffer) as { id: string; method: string };
          const result = method === "pane.process_info" ? { process_info: { pane_id: root, shell_pid: shellPid, foreground_process_group_id: null, foreground_processes: [] } }
            : method === "agent.get" ? { agent: { cwd: root } }
            : method === "pane.get" ? { pane: { pane_id: root, cwd: root } }
            : method === "pane.read" ? { read: { text: screen } }
            : null;
          if (result === null) throw new Error(`unexpected RPC ${method}`);
          client.end(`${JSON.stringify({ id, result })}\n`);
        },
      },
    });
  });

  afterEach(() => {
    for (const pid of started) { try { process.kill(pid, "SIGKILL"); } catch {} }
    listener.stop(true);
    for (const [name, value] of [["HERDR_SOCKET", before.socket], ["CODEX_HOME", before.home]] as const) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
  });

  /** One recorded rollout in `store`, as a conversation of the pane's folder; `id` renames its thread. */
  function storeRollout(store: string, text: string, id?: string): string {
    const [meta, ...rest] = (id === undefined ? text : text.replaceAll(JSON.parse(text.slice(0, text.indexOf("\n"))).payload.id, id)).split("\n");
    const header = JSON.parse(meta!) as { payload: { id: string; cwd: string } };
    header.payload.cwd = root;
    const file = join(store, "sessions", "2026", "12", "12", `rollout-2026-12-12T15-24-07-${header.payload.id}.jsonl`);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, [JSON.stringify(header), ...rest].join("\n"));
    const db = new Database(join(store, "state_5.sqlite"));
    db.exec("CREATE TABLE IF NOT EXISTS threads (id TEXT, rollout_path TEXT, cwd TEXT, archived INTEGER, agent_role TEXT, created_at INTEGER, updated_at INTEGER, source TEXT)");
    db.query("INSERT INTO threads VALUES (?, ?, ?, 0, NULL, 2, 2, 'cli')").run(header.payload.id, file, root);
    db.close();
    return file;
  }

  /** The pane's shell, in a terminal, running `name` (a stand-in holding `store`) in front; `READY` once it is unreadable. */
  async function paneRunning(name: string | null, store = home, server = false): Promise<number | null> {
    let shown = "";
    const want = name === null ? "$ " : "READY";
    const ready = Promise.withResolvers<void>();
    const decoder = new TextDecoder();
    const shell = Bun.spawn(["/bin/sh", "-i"], {
      cwd: root, env: { ...process.env, PS1: "$ ", ENV: "" },
      terminal: { cols: 80, rows: 24, data(_terminal, bytes) { shown += decoder.decode(bytes, { stream: true }); if (shown.includes(want)) ready.resolve(); } },
    });
    started.push(shell.pid);
    shellPid = shell.pid;
    if (name !== null) {
      mkdirSync(join(root, "server"), { recursive: true });
      shell.terminal!.write(`/bin/bash -c 'exec -a "$0" "$1" "$2" "$3" "$4"' ${join(root, name)} ${process.execPath} ${join(root, "stand-in.ts")} ${store}${server ? ` ${join(root, "server")}` : ""}\n`);
    }
    await Promise.race([ready.promise, shell.exited.then(() => { throw new Error(`the pane's shell ended: ${shown}`); })]);
    for (const [, pid] of shown.matchAll(/SERVER (\d+)/g)) started.push(Number(pid));
    if (name === null) return null;
    const [front] = readFileSync(`/proc/${shell.pid}/task/${shell.pid}/children`, "utf8").trim().split(" ").map(Number);
    started.push(front!);
    // as recorded: Codex is the terminal's foreground group, and its environment cannot be read
    expect(Number(readFileSync(`/proc/${shell.pid}/stat`, "utf8").split(") ")[1]!.split(" ")[5])).toBe(front!);
    expect(processEnviron(front!)).toBeNull();
    return front!;
  }

  const snapshot = (): SessionSnapshot => ({ panes: [{ pane_id: root, workspace_id: root, tab_id: root, terminal_id: root, agent: "codex", cwd: root, agent_status: "idle", focused: false, revision: 0 }],
    workspaces: [], tabs: [], agents: [], layouts: [], protocol: 1, version: "test" });

  it("reads the conversation the pane shows, of the store its Codex holds", async () => {
    const shown = storeRollout(home, recorded.rollouts.w80);
    storeRollout(home, recorded.rollouts.wpane);
    await paneRunning("codex");
    expect(await paneTranscript(root, undefined, snapshot())).toMatchObject({ source: "codex-transcript", path: shown, codexHome: home });
  }, 20_000);

  it("reads it from the store the app server it started names", async () => {
    const alt = join(root, "alt");
    const shown = storeRollout(alt, recorded.rollouts.w80);
    storeRollout(home, recorded.rollouts.wpane);
    await paneRunning("codex", alt, true);
    expect(await paneTranscript(root, undefined, snapshot())).toMatchObject({ source: "codex-transcript", path: shown, codexHome: alt });
  }, 20_000);

  it.each([
    ["the store it holds is none it can be", "codex", "elsewhere", ["w80"]],
    ["two conversations show what it shows", "codex", "codex", ["w80", "copy"]],
    ["no conversation shows what it shows", "codex", "codex", ["wpane"]],
    ["what runs in front is no Codex", "editor", "codex", ["w80"]],
    ["nothing runs in front of the shell", null, "codex", ["w80"]],
  ] as const)("shows the terminal when %s", async (_, name, folder, rollouts) => {
    const store = join(root, folder);
    for (const rollout of rollouts) storeRollout(home, rollout === "copy" ? recorded.rollouts.w80 : recorded.rollouts[rollout], rollout === "copy" ? "01a26ada-b577-73d2-a920-1547970b85d2" : undefined);
    if (store !== home) storeRollout(store, recorded.rollouts.wpane);
    await paneRunning(name, store);
    await expect(paneTranscript(root, undefined, snapshot())).rejects.toMatchObject({ message: "no_session_path" });
  }, 20_000);
});
