/**
 * What the kernel still tells of a Codex whose /proc entry it hides (#6551). Codex 0.177 makes itself non-dumpable when
 * it sees hc's resume token (OSC7577_TOKEN): its cwd, environment and descriptors cannot be read, so hc reports no
 * foreground for its pane and its store (CODEX_HOME) cannot be read either. Its stat and cmdline stay readable to a
 * process of the same user, and so does the kernel's lock table. Facts recorded on hc 0.1.23 with Codex 0.177.3:
 * apps/host/fixtures/codex-hc-unreadable-0.177.3.json. Linux only. Any doubt leaves the pane to its terminal.
 */
import { readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { join } from "node:path";
import { codexAppServerSocket, codexArgsAt } from "./codex-executable.ts";
import { certainProcessCodexHome, processCodexHome } from "./codex-home.ts";

interface ProcessStat {
  readonly parent: number;
  readonly group: number;
  readonly session: number;
  readonly terminal: number;
  readonly terminalGroup: number;
  /** stat field 22, the start in ticks after boot: a pid that comes back for another process starts later */
  readonly birth: number;
}

function statOf(proc: string, pid: number): ProcessStat | null {
  let text: string;
  try { text = readFileSync(`${proc}/${pid}/stat`, "utf8"); } catch { return null; }
  // the name may hold spaces and parentheses: the fields follow its last ") "
  const fields = text.slice(text.lastIndexOf(") ") + 2).split(" ").map(Number);
  return { parent: fields[1]!, group: fields[2]!, session: fields[3]!, terminal: fields[4]!, terminalGroup: fields[5]!, birth: fields[19]! };
}

/** null when a thread's list cannot be read: a branch that cannot be read is not an empty one */
function childrenOf(proc: string, pid: number): number[] | null {
  try {
    return readdirSync(`${proc}/${pid}/task`).flatMap((task) =>
      readFileSync(`${proc}/${pid}/task/${task}/children`, "utf8").split(" ").filter((word) => word !== "").map(Number));
  } catch { return null; }
}

/** How many processes may stand between a shell and the job it runs in front (an `env`, a wrapper script). */
const DESCENT_MAX = 8;

/** Codex's commands that run no TUI, and their aliases: none of them shows a conversation in the pane. */
const NO_TUI = new Set(["exec", "e", "app-server", "mcp-server", "mcp", "login", "logout", "apply", "a", "sandbox", "debug",
  "completion", "cloud", "proto", "responses-api-proxy", "stdio-to-uds", "generate-ts", "features", "help", "-h", "--help", "-V", "--version"]);

/** A Codex only the kernel shows, and the starts (stat field 22) of it and of the pane's shell, which bind every read to them. */
export interface UnreadableCodex {
  readonly pid: number;
  readonly argv: string[];
  readonly unreadable: { readonly birth: number; readonly shell: number; readonly shellBirth: number };
}

/** The key a pane's Codex processes are told apart by (codexProcessesOf): the pids with their starts. */
export const UNREADABLE_KEY = "unreadable:";
export const unreadableKey = ({ pid, unreadable }: UnreadableCodex): string =>
  `${UNREADABLE_KEY}${unreadable.shell}@${unreadable.shellBirth}>${pid}@${unreadable.birth}`;

/**
 * The Codex TUI a pane's terminal runs in front when the runtime names nothing there: the shell's stat names its
 * terminal's foreground process group (tpgid), and only that group's leader counts, a process of the shell's session
 * and terminal below the shell, whose command line runs Codex's TUI. Never another member of its group or a helper it
 * started: an app server another program in front runs shows no conversation of the pane. `proc`: where procfs is mounted.
 */
export function ttyForegroundCodex(shellPid: number, proc = "/proc"): UnreadableCodex | null {
  const shell = statOf(proc, shellPid);
  // the shell itself in front, or no terminal: nothing runs in front of it
  if (shell === null || shell.terminalGroup <= 0 || shell.terminalGroup === shell.group) return null;
  const pid = shell.terminalGroup;
  const leader = statOf(proc, pid);
  if (leader === null || leader.group !== pid || leader.session !== shell.session || leader.terminal !== shell.terminal
    || leader.terminalGroup !== pid) return null;
  // below the shell, every process between them read and in its session
  let parent = leader.parent;
  for (let depth = 0; parent !== shellPid; depth++) {
    const above = depth < DESCENT_MAX && parent > 1 ? statOf(proc, parent) : null;
    if (above === null || above.session !== shell.session) return null;
    parent = above.parent;
  }
  let argv: string[];
  try { argv = readFileSync(`${proc}/${pid}/cmdline`, "utf8").split("\0"); } catch { return null; }
  if (argv.at(-1) === "") argv.pop();
  const args = codexArgsAt(argv);
  if (args === null || argv.slice(args, argv.includes("--") ? argv.indexOf("--") : undefined).some((word) => NO_TUI.has(word))) return null;
  // the same two processes, the same one in front, once the command line was read: a pid comes back for another process
  const shellNow = statOf(proc, shellPid);
  if (statOf(proc, pid)?.birth !== leader.birth || shellNow?.birth !== shell.birth || shellNow.terminalGroup !== pid) return null;
  return { pid, argv, unreadable: { birth: leader.birth, shell: shellPid, shellBirth: shell.birth } };
}

export type CodexStore = { readonly placed: true; readonly home: string | null } | { readonly placed: false };

/**
 * The store a Codex keeps. A process the runtime reports: as processCodexHome reads it (`home` null: its environment
 * names no store, so it keeps the default). One only the kernel shows (ttyForegroundCodex): the store it holds locked
 * now (lockedCodexHome), read fresh while the very process found stays (its start), and only while its environment
 * refuses the read (EACCES), as Codex's own does; not `placed` for anything else, a gone process included. The stores
 * it can keep: `defaultHome`, and the one each app server it started names (the first Codex of a store starts that
 * store's app server as its child).
 */
export async function processCodexStore(codex: { readonly pid: number; readonly argv?: readonly string[]; readonly unreadable?: { readonly birth: number } },
  defaultHome: string): Promise<CodexStore> {
  const { pid, unreadable } = codex;
  if (unreadable === undefined) return { placed: true, home: await processCodexHome(pid, codex.argv) };
  const unplaced = { placed: false } as const;
  const same = () => statOf("/proc", pid)?.birth === unreadable.birth;
  if (!same()) return unplaced;
  try {
    readFileSync(`/proc/${pid}/environ`);
    return unplaced;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EACCES") return unplaced;
  }
  const children = childrenOf("/proc", pid);
  if (children === null) return unplaced;
  const servers = await Promise.all(children.flatMap((child) => {
    let argv: string[];
    try { argv = readFileSync(`/proc/${child}/cmdline`, "utf8").split("\0"); } catch { return []; }
    return codexAppServerSocket(argv) !== null ? [certainProcessCodexHome(child, argv)] : [];
  }));
  const locked = lockedCodexHome(pid, [defaultHome, ...servers.filter((server): server is string => server !== null)]);
  return locked !== null && same() ? { placed: true, home: locked } : unplaced;
}

/** A held POSIX lock in /proc/locks: its owner, and the device (major, minor, in hex) and inode of the file. */
const POSIX_LOCK = /^\d+:\s+POSIX\s+\S+\s+(?:READ|WRITE)\s+(\d+)\s+([0-9a-f]+):([0-9a-f]+):(\d+)\s/;

/**
 * Of `homes`, the one store whose database (state_5.sqlite, the file itself) a process holds locked, in the kernel's lock
 * table: a running Codex holds SQLite's read locks on its store's state_5.sqlite (recorded with Codex 0.177.3 in every
 * state, fresh to resumed: apps/host/fixtures/codex-hc-unreadable-0.177.3.json). null for none, more than one, or a
 * store that cannot be read.
 */
export function lockedCodexHome(pid: number, homes: readonly string[], table = (): string => readFileSync("/proc/locks", "utf8")): string | null {
  let text: string;
  try { text = table(); } catch { return null; }
  const held = new Set(text.split("\n").flatMap((line) => {
    const lock = POSIX_LOCK.exec(line);
    return lock !== null && Number(lock[1]) === pid ? [`${BigInt(`0x${lock[2]}`)}:${BigInt(`0x${lock[3]}`)}:${lock[4]}`] : [];
  }));
  const proven = new Map<string, string>();
  for (const home of homes) {
    let stat;
    try { stat = statSync(join(home, "state_5.sqlite"), { bigint: true, throwIfNoEntry: false }); } catch { return null; }
    if (stat === undefined) continue;
    // glibc's dev_t: the kernel's lock table names the device by its major and minor numbers
    const major = ((stat.dev >> 8n) & 0xfffn) | ((stat.dev >> 32n) & ~0xfffn);
    const minor = (stat.dev & 0xffn) | ((stat.dev >> 12n) & ~0xffn);
    if (!held.has(`${major}:${minor}:${stat.ino}`)) continue;
    try { proven.set(realpathSync(home), home); } catch { return null; }
  }
  return proven.size === 1 ? [...proven.values()][0]! : null;
}
