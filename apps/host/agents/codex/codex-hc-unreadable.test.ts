/**
 * A Codex the runtime cannot read (#6551): Codex 0.177 makes itself non-dumpable when it sees hc's resume token
 * (OSC7577_TOKEN), so hc reports no foreground for its pane and its environment and descriptors cannot be read.
 * Facts recorded on hc 0.1.23 with Codex 0.177.3: fixtures/codex-hc-unreadable-0.177.3.json.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { chmodSync, closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { processEnviron } from "../../platform/process-env.ts";
import { processStartIdentity } from "../../platform/process-start.ts";
import { paneTranscript } from "../../panes/transcript-paths.ts";
import { readKnownPrompt } from "../../panes/prompt-read.ts";
import { codexTranscriptPath, paneCodexHomePlaced } from "./codex.ts";
import { processCodexHome } from "./codex-home.ts";
import { lockedCodexHome, processCodexStore, ttyForegroundCodex } from "./codex-unreadable.ts";
import type { SessionSnapshot } from "../../../../packages/protocol/protocol.ts";

interface RecordedProcess {
  pid: number;
  stat: { comm: string; state: string; ppid: number; pgrp: number; session: number; tty_nr: number; tpgid: number; starttime: number };
  cmdline: string[];
  children?: number[];
}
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
    writeFileSync(join(proc, String(pid), "stat"),
      `${pid} (${stat.comm}) ${stat.state} ${stat.ppid} ${stat.pgrp} ${stat.session} ${stat.tty_nr} ${stat.tpgid} 4194560 0 0 0 0 0 0 0 0 20 0 1 0 ${stat.starttime}\n`);
    writeFileSync(join(proc, String(pid), "cmdline"), cmdline.join("\0"));
    writeFileSync(join(proc, String(pid), "task", String(pid), "children"), children.map((child) => `${child} `).join(""));
  }
}

const found = (shell: RecordedProcess, tui: RecordedProcess) =>
  ({ pid: tui.pid, argv: tui.cmdline.slice(0, -1), unreadable: { birth: tui.stat.starttime, shell: shell.pid, shellBirth: shell.stat.starttime } });

describe("the Codex in front of a pane's shell, from the kernel", () => {
  it("is the tty's foreground group leader below the shell, without the app server it started in a session of its own", () => {
    const { shell, tui, appServers } = recorded.ownStoreWithAppServer;
    const proc = join(root, "proc");
    writeProc(proc, [{ ...shell, children: [tui.pid] }, { ...tui, children: appServers.map(({ pid }) => pid) }, ...appServers]);
    expect(ttyForegroundCodex(shell.pid, proc)).toEqual(found(shell, tui));
  });

  it("keeps a resumed Codex's arguments", () => {
    const { shell, tui } = recorded.resumed;
    const proc = join(root, "proc");
    writeProc(proc, [{ ...shell, children: [tui.pid] }, tui]);
    expect(ttyForegroundCodex(shell.pid, proc)).toEqual(found(shell, tui));
    expect(tui.cmdline.slice(1, -1)).toEqual(["resume", "--last"]);
  });

  /** The recorded resumed pane, its foreground leader changed by `leader`, with `member` in the leader's group below it. */
  function paneWith(leader: { readonly stat?: Partial<RecordedProcess["stat"]>; readonly cmdline?: readonly string[] }, member?: readonly string[]) {
    const { shell, tui } = recorded.resumed;
    const child = { pid: tui.pid + 1, stat: { ...tui.stat, ppid: tui.pid }, cmdline: [...(member ?? []), ""] };
    const proc = join(root, "proc");
    writeProc(proc, [{ ...shell, children: [tui.pid] },
      { pid: tui.pid, stat: { ...tui.stat, ...leader.stat }, cmdline: [...(leader.cmdline ?? tui.cmdline)], children: member ? [child.pid] : [] },
      ...member ? [child] : []]);
    return ttyForegroundCodex(shell.pid, proc);
  }
  const appServer = ["/home/u/.codex/packages/app-server-daemon/releases/0.177.3/bin/codex", "app-server", "--listen", "unix://"];

  it("is the leader alone, not a Codex its group also holds", () => {
    const { shell, tui } = recorded.resumed;
    expect(paneWith({}, ["/usr/bin/codex"])).toEqual(found(shell, tui));
  });

  it.each([
    ["a program that is no Codex leads it, with a Codex app server in its group", { cmdline: ["/usr/bin/vim", "notes.md", ""] }, appServer],
    ["its leader runs a Codex command with no TUI", { cmdline: [...appServer, ""] }, undefined],
    ["its leader does not lead its own group", { stat: { pgrp: recorded.resumed.shell.stat.pgrp } }, undefined],
    ["its leader runs in another session", { stat: { session: 1 } }, undefined],
    ["its leader is not below the shell", { stat: { ppid: 1 } }, undefined],
    ["a process between the shell and its leader cannot be read", { stat: { ppid: 4_000_000 } }, undefined],
  ] as const)("is none when %s", (_, leader, member) => {
    expect(paneWith(leader, member)).toBeNull();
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

  it("is none for a lock on the database's -shm file alone", () => {
    const { tui, tuiLocks } = recorded.resumed;
    const table = lockTable(tui.pid, tuiLocks.filter(({ file }) => file !== ".codex/state_5.sqlite"), { ".codex": home });
    writeFileSync(join(home, "state_5.sqlite"), "");
    expect(lockedCodexHome(tui.pid, [home], () => table)).toBeNull();
  });

  it.skipIf(process.getuid?.() === 0)("is none while a store it could keep cannot be read", () => {
    const { tui, tuiLocks } = recorded.resumed;
    const table = lockTable(tui.pid, tuiLocks, { ".codex": home });
    const closed = join(root, "closed");
    mkdirSync(closed);
    chmodSync(closed, 0o000);
    try { expect(lockedCodexHome(tui.pid, [closed, home], () => table)).toBeNull(); }
    finally { chmodSync(closed, 0o700); }
  });
});

describe.skipIf(process.platform !== "linux")("the store of a Codex only the kernel shows", () => {
  it("is none once that process is gone, or its pid names a process started since", async () => {
    const gone = Bun.spawn(["/bin/sleep", "30"]);
    const birth = processStartIdentity(gone.pid)!;
    gone.kill("SIGKILL");
    await gone.exited;
    expect(await processCodexStore({ pid: gone.pid, unreadable: { birth } }, home)).toEqual({ placed: false });
    const other = Bun.spawn(["/bin/sleep", "30"]);
    try {
      expect(await processCodexStore({ pid: other.pid, unreadable: { birth: processStartIdentity(other.pid)! - 1 } }, home)).toEqual({ placed: false });
      // the same process, whose environment can be read: not the Codex that hides it
      expect(await processCodexStore({ pid: other.pid, unreadable: { birth: processStartIdentity(other.pid)! } }, home)).toEqual({ placed: false });
    } finally { other.kill("SIGKILL"); }
  });
});

/**
 * hc's pane as recorded: an interactive shell in a terminal, `pane.process_info` naming the shell and nothing in front.
 * The stand-in Codex holds the lock the recorded Codex's SQLite holds on its store (a POSIX read lock on state_5.sqlite
 * over SQLite's shared range) and then makes itself non-dumpable, as Codex 0.177 does when it sees OSC7577_TOKEN; it
 * can also start an app server of its store in a session of its own, or wait for a line before it hides.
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
    if (process.env.STANDIN_HOLD) {
      console.log("LOCKED");
      await new Promise((resolve) => process.stdin.once("data", resolve));
    }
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
  /** What Codex's app server does for each thread it loads: a write flock on thread-writer-locks/<thread>.lock, held open. */
  const loader = `
    import { openSync } from "node:fs";
    import { dlopen, FFIType } from "bun:ffi";
    const { symbols } = dlopen("libc.so.6", { flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 } });
    for (const file of process.argv.slice(2)) if (symbols.flock(openSync(file, "w"), 2) !== 0) throw new Error("LOCK_EX");
    console.log("LOADED");
    setInterval(() => {}, 1 << 30);
  `;
  let started: number[];
  let listener: ReturnType<typeof Bun.listen>;
  let shellPid: number;
  let screen: string;
  /** what `pane.process_info` names in front of the shell (none, as recorded), after `replies` (one per ask) ran out */
  let reported: { pid: number; argv: string[] }[];
  let replies: { pid: number; argv: string[] }[][];
  /** how many conversations were resolved (each asks `agent.get` once) */
  let resolutions: number;
  const before = { socket: process.env["HERDR_SOCKET"], home: process.env["CODEX_HOME"] };

  beforeEach(() => {
    started = [];
    screen = recorded.screen.text;
    reported = [];
    replies = [];
    resolutions = 0;
    writeFileSync(join(root, "stand-in.ts"), standIn);
    writeFileSync(join(root, "loader.ts"), loader);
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
          if (method === "agent.get") resolutions += 1;
          const result = method === "pane.process_info" ? { process_info: { pane_id: root, shell_pid: shellPid, foreground_process_group_id: null, foreground_processes: replies.shift() ?? reported } }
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

  /** One recorded rollout in `store`, as a conversation of `cwd` (the pane's folder); `id` renames its thread. */
  function storeRollout(store: string, text: string, id?: string, cwd = root): string {
    const [meta, ...rest] = (id === undefined ? text : text.replaceAll(JSON.parse(text.slice(0, text.indexOf("\n"))).payload.id, id)).split("\n");
    const header = JSON.parse(meta!) as { payload: { id: string; cwd: string } };
    header.payload.cwd = cwd;
    const file = join(store, "sessions", "2026", "12", "12", `rollout-2026-12-12T15-24-07-${header.payload.id}.jsonl`);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, [JSON.stringify(header), ...rest].join("\n"));
    const db = new Database(join(store, "state_5.sqlite"));
    db.exec("CREATE TABLE IF NOT EXISTS threads (id TEXT, rollout_path TEXT, cwd TEXT, archived INTEGER, agent_role TEXT, created_at INTEGER, updated_at INTEGER, source TEXT)");
    db.query("INSERT INTO threads VALUES (?, ?, ?, 0, NULL, 2, 2, 'cli')").run(header.payload.id, file, cwd);
    db.close();
    return file;
  }

  /** The threads of these rollouts loaded, as the store's app server keeps every thread a TUI shows. */
  async function loaded(store: string, rollouts: string[]) {
    mkdirSync(join(store, "thread-writer-locks"), { recursive: true });
    const locks = rollouts.map((rollout) => join(store, "thread-writer-locks", `${basename(rollout).slice(-42, -6)}.lock`));
    const holder = Bun.spawn([process.execPath, join(root, "loader.ts"), ...locks], { stdin: "ignore", stdout: "pipe", stderr: "inherit" });
    started.push(holder.pid);
    const { value } = await holder.stdout.getReader().read();
    expect(new TextDecoder().decode(value)).toBe("LOADED\n");
  }

  /**
   * The pane's shell, in a terminal, running `name` (a stand-in holding `store`) in front; resolves once it is unreadable.
   * `env`: assignments its command line starts with; `whileReadable`: run before the stand-in hides itself.
   */
  async function paneRunning(name: string | null, store = home,
    options: { server?: boolean; env?: string; whileReadable?: (pid: number, argv: string[]) => Promise<void> } = {}): Promise<number | null> {
    let shown = "";
    const waits: { text: string; resolve: () => void }[] = [];
    const decoder = new TextDecoder();
    const shell = Bun.spawn(["/bin/sh", "-i"], {
      cwd: root, env: { ...process.env, PS1: "$ ", ENV: "" },
      terminal: { cols: 80, rows: 24, data(_terminal, bytes) {
        shown += decoder.decode(bytes, { stream: true });
        for (const wait of waits) if (shown.includes(wait.text)) wait.resolve();
      } },
    });
    started.push(shell.pid);
    shellPid = shell.pid;
    const ended = shell.exited.then(() => { throw new Error(`the pane's shell ended: ${shown}`); });
    const until = (text: string) => {
      const wait = Promise.withResolvers<void>();
      waits.push({ text, resolve: wait.resolve });
      if (shown.includes(text)) wait.resolve();
      return Promise.race([wait.promise, ended]);
    };
    if (name === null) {
      await until("$ ");
      return null;
    }
    mkdirSync(join(root, "server"), { recursive: true });
    const env = `${options.env ?? ""}${options.whileReadable ? " STANDIN_HOLD=1" : ""}`;
    shell.terminal!.write(`${env} /bin/bash -c 'exec -a "$0" "$1" "$2" "$3" "$4"' ${join(root, name)} ${process.execPath} ${join(root, "stand-in.ts")} ${store}${options.server ? ` ${join(root, "server")}` : ""}\n`);
    const front = () => Number(readFileSync(`/proc/${shell.pid}/task/${shell.pid}/children`, "utf8").trim().split(" ")[0]);
    if (options.whileReadable) {
      await until("LOCKED");
      const argv = readFileSync(`/proc/${front()}/cmdline`, "utf8").split("\0").slice(0, -1);
      await options.whileReadable(front(), argv);
      shell.terminal!.write("\n");
    }
    await until("READY");
    for (const [, pid] of shown.matchAll(/SERVER (\d+)/g)) started.push(Number(pid));
    const pid = front();
    started.push(pid);
    // as recorded: Codex is the terminal's foreground group, and its environment cannot be read
    expect(Number(readFileSync(`/proc/${shell.pid}/stat`, "utf8").split(") ")[1]!.split(" ")[5])).toBe(pid);
    expect(processEnviron(pid)).toBeNull();
    return pid;
  }

  const snapshot = (): SessionSnapshot => ({ panes: [{ pane_id: root, workspace_id: root, tab_id: root, terminal_id: root, agent: "codex", cwd: root, agent_status: "idle", focused: false, revision: 0 }],
    workspaces: [], tabs: [], agents: [], layouts: [], protocol: 1, version: "test" });

  it("reads the conversation the pane shows, of the store its Codex holds", async () => {
    const shown = storeRollout(home, recorded.rollouts.w80);
    await loaded(home, [shown, storeRollout(home, recorded.rollouts.wpane)]);
    await paneRunning("codex");
    expect(await paneTranscript(root, undefined, snapshot())).toMatchObject({ source: "codex-transcript", path: shown, codexHome: home });
  }, 20_000);

  it("reads it from the store the app server it started names", async () => {
    const alt = join(root, "alt");
    const shown = storeRollout(alt, recorded.rollouts.w80);
    storeRollout(home, recorded.rollouts.wpane);
    await loaded(alt, [shown]);
    await paneRunning("codex", alt, { server: true });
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

  it("shows the terminal when a thread of another folder that shows the same is loaded too", async () => {
    const shown = storeRollout(home, recorded.rollouts.w80);
    await loaded(home, [shown, storeRollout(home, recorded.rollouts.w80, "01a26ada-b577-73d2-a920-1547970b85d2", join(dirname(root), "another-folder"))]);
    await paneRunning("codex");
    await expect(paneTranscript(root, undefined, snapshot())).rejects.toMatchObject({ message: "no_session_path" });
  }, 20_000);

  describe("with answers too short for the long match", () => {
    // as in codex-processes.test.ts: two replies under the prompts they answered, neither long enough alone
    const shown: [prompt: string, reply: string][] = [["Build the release for the first fixture", "The build finished without errors this time."],
      ["Now check the first fixture's branch", "All checks on the feature branch pass again."]];
    /** A conversation of `cwd` in the default store that ends with the two exchanges the screen shows, after `earlier` ones. */
    function shortRollout(id: string, cwd: string, earlier: [prompt: string, reply: string][] = []): string {
      const events = [...earlier, ...shown].flatMap(([prompt, reply]) => [{ type: "user_message", message: prompt }, { type: "agent_message", message: reply }]);
      return storeRollout(home, [{ type: "session_meta", payload: { id, cwd } }, ...events.map((payload) => ({ type: "event_msg", payload }))]
        .map((entry) => JSON.stringify(entry)).join("\n") + "\n", undefined, cwd);
    }

    it.each([
      ["reads the folder's conversation while only it is loaded", false],
      ["shows the terminal while only another folder's conversation that shows the same is loaded", true],
    ] as const)("%s", async (_, otherLoaded) => {
      const own = shortRollout("01a26ada-b577-73d2-a920-1547970b85e1", root);
      const other = shortRollout("01a26ada-b577-73d2-a920-1547970b85e2", join(dirname(root), "another-folder"),
        [["Set up the second fixture", "The second fixture is ready for a build."]]);
      await loaded(home, [otherLoaded ? other : own]);
      screen = `OpenAI Codex (v0.177.3)\n\n${shown.map(([prompt, reply]) => `› ${prompt}\n\n• ${reply}\n\n`).join("")}› `;
      await paneRunning("codex");
      const read = paneTranscript(root, undefined, snapshot());
      if (otherLoaded) await expect(read).rejects.toMatchObject({ message: "no_session_path" });
      else expect(await read).toMatchObject({ source: "codex-transcript", path: own, codexHome: home });
    }, 20_000);
  });

  /**
   * A Codex only the kernel shows in front, its question "Which split?" left unanswered in the default store, whose
   * collapsed queue a first read shows; returns the other store, whose rollout asks "Which seed?" in the same way.
   */
  async function queueOfRecoveredCodex(front: "codex" | null = "codex"): Promise<{ elsewhere: string; seed: string }> {
    const ask = (call: string, title: string) => JSON.stringify({ type: "response_item", payload: { type: "function_call", name: "request_user_input_async",
      call_id: call, arguments: JSON.stringify({ questions: [{ title, options: ["train", "test"] }] }) } });
    await loaded(home, [storeRollout(home, `${recorded.rollouts.w80.trimEnd()}\n${ask("call_1", "Which split?")}\n`)]);
    const elsewhere = join(root, "elsewhere");
    const seed = storeRollout(elsewhere, `${recorded.rollouts.wpane.trimEnd()}\n${ask("call_2", "Which seed?")}\n`);
    // the collapsed queue shows only a count, the same for both
    screen = recorded.screen.text.replace("› Ask Codex to do anything", "• Queued follow-up inputs\n  ? 1 question · 8s\n    alt+↑ to answer\n› Ask Codex to do anything");
    await paneRunning(front);
    if (front !== null) expect((await readKnownPrompt(root, { cwd: root }, "codex")).prompt).toMatchObject({ queued: "collapsed", question: "Which split?" });
    return { elsewhere, seed };
  }

  /**
   * A Codex the runtime reports, on `store` and the conversation `rollout` (its environment names its store, and it
   * holds its rollout open); returns what `pane.process_info` names for it.
   */
  function reportedCodex(store: string, rollout: string): { pid: number; argv: string[] }[] {
    const held = openSync(rollout, "r");
    const other = Bun.spawn(["/bin/sleep", "600"], { env: { ...process.env, CODEX_HOME: store }, stdin: held, stdout: "ignore", stderr: "ignore" });
    closeSync(held);
    started.push(other.pid);
    return [{ pid: other.pid, argv: [join(root, "codex"), "600"] }];
  }

  /** The collapsed queue's question a read of the pane shows, and how many conversations that read resolved. */
  async function queuedRead(): Promise<{ question: string | undefined; resolved: number }> {
    const before = resolutions;
    const { prompt } = await readKnownPrompt(root, { cwd: root }, "codex");
    return { question: prompt?.question, resolved: resolutions - before };
  }

  it("gives a collapsed queue no question of an earlier Codex of the pane once one on another store is in front", async () => {
    const { elsewhere } = await queueOfRecoveredCodex();
    await paneRunning("codex", elsewhere);
    expect((await readKnownPrompt(root, { cwd: root }, "codex")).prompt).toBeNull();
  }, 30_000);

  it("gives a Codex the runtime reports no question of an earlier one only the kernel showed, and keeps its own lookup", async () => {
    const { elsewhere, seed } = await queueOfRecoveredCodex();
    // within the lookup's 15 seconds, a Codex the runtime reports comes to the front, on its own store and conversation
    reported = reportedCodex(elsewhere, seed);
    expect(await queuedRead()).toEqual({ question: "Which seed?", resolved: 1 });
    // the same Codex still in front: its conversation, as resolved a moment ago, without resolving it again
    expect(await queuedRead()).toEqual({ question: "Which seed?", resolved: 0 });
  }, 30_000);

  it("gives the hidden Codex back in front its own question, not the one the runtime reported a moment ago", async () => {
    const { elsewhere, seed } = await queueOfRecoveredCodex();
    reported = reportedCodex(elsewhere, seed);
    expect(await queuedRead()).toEqual({ question: "Which seed?", resolved: 1 });
    // within the lookup's 15 seconds the runtime names nothing again, and the hidden Codex is still in front
    reported = [];
    expect(await queuedRead()).toEqual({ question: "Which split?", resolved: 1 });
  }, 30_000);

  it("gives each Codex the runtime reports in turn its own question", async () => {
    const { elsewhere, seed } = await queueOfRecoveredCodex();
    reported = reportedCodex(elsewhere, seed);
    expect(await queuedRead()).toEqual({ question: "Which seed?", resolved: 1 });
    // within the lookup's 15 seconds another Codex the runtime reports comes to the front, on a store of its own
    const third = join(root, "third");
    const fold = storeRollout(third, `${recorded.rollouts.wpane.trimEnd()}\n${JSON.stringify({ type: "response_item", payload: { type: "function_call",
      name: "request_user_input_async", call_id: "call_3", arguments: JSON.stringify({ questions: [{ title: "Which fold?", options: ["train", "test"] }] }) } })}\n`,
      "01a26ada-b577-73d2-a920-1547970b85f3");
    reported = reportedCodex(third, fold);
    expect(await queuedRead()).toEqual({ question: "Which fold?", resolved: 1 });
  }, 30_000);

  it("gives a Codex the runtime reports no question of one only the kernel showed while a read sampled it once", async () => {
    const { elsewhere, seed } = await queueOfRecoveredCodex();
    // the runtime names B for the read's first ask alone; the store, the conversation and every check after it find the
    // hidden Codex still in front
    const b = reportedCodex(elsewhere, seed);
    replies = [b];
    await readKnownPrompt(root, { cwd: root }, "codex");
    // B again within the lookup's 15 seconds, reported throughout
    reported = b;
    expect((await queuedRead()).question).toBe("Which seed?");
  }, 30_000);

  it("resolves a hidden Codex's queue on every read", async () => {
    await queueOfRecoveredCodex();
    expect(await queuedRead()).toEqual({ question: "Which split?", resolved: 1 });
    expect(await queuedRead()).toEqual({ question: "Which split?", resolved: 1 });
  }, 30_000);

  it("keeps no lookup that found no Codex in front, for one the runtime reports to come after it", async () => {
    const { elsewhere, seed } = await queueOfRecoveredCodex(null);
    expect(await queuedRead()).toEqual({ question: undefined, resolved: 1 });
    expect(await queuedRead()).toEqual({ question: undefined, resolved: 1 });
    reported = reportedCodex(elsewhere, seed);
    expect(await queuedRead()).toEqual({ question: "Which seed?", resolved: 1 });
  }, 30_000);

  it("takes no store an earlier read of the same pid and arguments named, only the one it holds", async () => {
    const alt = join(root, "alt");
    await loaded(alt, [storeRollout(alt, recorded.rollouts.w80)]);
    storeRollout(home, recorded.rollouts.wpane);
    await paneRunning("codex", home, { env: `CODEX_HOME=${alt}`, whileReadable: async (pid, argv) => expect(await processCodexHome(pid, argv)).toBe(alt) });
    await expect(paneTranscript(root, undefined, snapshot())).rejects.toMatchObject({ message: "no_session_path" });
  }, 20_000);

  it("gives a queue lookup that checks no store nothing from a store its Codex is not proven to hold", async () => {
    await loaded(home, [storeRollout(home, recorded.rollouts.w80)]);
    storeRollout(join(root, "elsewhere"), recorded.rollouts.wpane);
    await paneRunning("codex", join(root, "elsewhere"));
    const store = await paneCodexHomePlaced(root);
    expect(store).toEqual({ home, placed: false });
    // as the collapsed queue's lookup read it before (panes/prompt-read.ts): no store check asked for
    expect(await codexTranscriptPath(root, root, store.home, undefined, false, false)).toBeNull();
  }, 20_000);
});
