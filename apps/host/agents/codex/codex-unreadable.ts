/**
 * What the kernel still tells of a Codex whose /proc entry it hides (#6551). Codex 0.177 makes itself non-dumpable when
 * it sees hc's resume token (OSC7577_TOKEN): its cwd, environment and descriptors cannot be read, so hc reports no
 * foreground for its pane and its store (CODEX_HOME) cannot be read either. Its stat and cmdline stay readable to a
 * process of the same user, and so does the kernel's lock table. Facts recorded on hc 0.1.23 with Codex 0.177.3:
 * apps/host/fixtures/codex-hc-unreadable-0.177.3.json. Linux only.
 */
import { readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { join } from "node:path";
import { codexAppServerSocket, isCodexExecutable } from "./codex-executable.ts";
import { certainProcessCodexHome, processCodexHome } from "./codex-home.ts";

/** a terminal's foreground job, not a whole PC */
const JOB_MAX = 64;

interface ProcessStat { readonly group: number; readonly session: number; readonly terminalGroup: number }

function statOf(proc: string, pid: number): ProcessStat | null {
  let text: string;
  try { text = readFileSync(`${proc}/${pid}/stat`, "utf8"); } catch { return null; }
  // the name may hold spaces and parentheses: the fields follow its last ") "
  const fields = text.slice(text.lastIndexOf(") ") + 2).split(" ");
  return { group: Number(fields[2]), session: Number(fields[3]), terminalGroup: Number(fields[5]) };
}

function childrenOf(proc: string, pid: number): number[] {
  try {
    return readdirSync(`${proc}/${pid}/task`).flatMap((task) =>
      readFileSync(`${proc}/${pid}/task/${task}/children`, "utf8").split(" ").filter((word) => word !== "").map(Number));
  } catch { return []; }
}

/**
 * The Codex a pane's terminal runs in front when the runtime names nothing there: the shell's stat names its terminal's
 * foreground process group (tpgid). Only processes of that group below the shell, in the shell's session, count: what
 * the pane's keyboard reaches (an app server Codex starts runs in a session of its own). `proc`: where procfs is mounted.
 */
export function ttyForegroundCodex(shellPid: number, proc = "/proc"): { pid: number; argv: string[] }[] {
  const shell = statOf(proc, shellPid);
  // the shell itself in front, or no terminal: nothing runs in front of it
  if (shell === null || shell.terminalGroup <= 0 || shell.terminalGroup === shell.group) return [];
  const front: number[] = [];
  const seen = new Set([shellPid]);
  let level = [shellPid];
  while (level.length > 0 && seen.size < JOB_MAX) {
    const next: number[] = [];
    for (const parent of level) {
      for (const child of childrenOf(proc, parent)) {
        if (seen.has(child)) continue;
        seen.add(child);
        const stat = statOf(proc, child);
        if (stat === null || stat.session !== shell.session) continue;
        next.push(child);
        if (stat.group === shell.terminalGroup) front.push(child);
      }
    }
    level = next;
  }
  return front.flatMap((pid) => {
    let argv: string[];
    try { argv = readFileSync(`${proc}/${pid}/cmdline`, "utf8").split("\0"); } catch { return []; }
    if (argv.at(-1) === "") argv.pop();
    return isCodexExecutable(argv) ? [{ pid, argv }] : [];
  });
}

/**
 * The store a Codex keeps, as processCodexHome reads it, or where its environment cannot be read, the store the kernel
 * shows it holding locked (lockedCodexHome). `home` null: its environment names no store, so it keeps the default;
 * not `placed`: nothing it shows says which store it keeps. The stores it can keep: `defaultHome`, and the one each
 * app server it started names (the first Codex of a store starts that store's app server as its child).
 */
export async function processCodexStore(pid: number, argv: readonly string[] | undefined, defaultHome: string): Promise<CodexStore> {
  const home = await processCodexHome(pid, argv);
  if (home !== null || process.platform !== "linux") return { placed: true, home };
  // only a running process that refuses the read (EACCES) hides its store; a gone one keeps the answer it had
  try { readFileSync(`/proc/${pid}/environ`); return { placed: true, home: null }; }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "EACCES") return { placed: true, home: null }; }
  const servers = await Promise.all(childrenOf("/proc", pid).flatMap((child) => {
    let argv: string[];
    try { argv = readFileSync(`/proc/${child}/cmdline`, "utf8").split("\0"); } catch { return []; }
    return codexAppServerSocket(argv) !== null ? [certainProcessCodexHome(child, argv)] : [];
  }));
  const locked = lockedCodexHome(pid, [defaultHome, ...servers.filter((server): server is string => server !== null)]);
  return locked === null ? { placed: false } : { placed: true, home: locked };
}

export type CodexStore = { readonly placed: true; readonly home: string | null } | { readonly placed: false };

/** A held POSIX lock in /proc/locks: its owner, and the device (major, minor, in hex) and inode of the file. */
const POSIX_LOCK = /^\d+:\s+POSIX\s+\S+\s+(?:READ|WRITE)\s+(\d+)\s+([0-9a-f]+):([0-9a-f]+):(\d+)\s/;

/**
 * Of `homes`, the one store whose database a process holds locked, in the kernel's lock table: a running Codex holds
 * SQLite's read locks on its store's state_5.sqlite and state_5.sqlite-shm (recorded with Codex 0.177.3 in every state,
 * fresh to resumed: apps/host/fixtures/codex-hc-unreadable-0.177.3.json). null for none, or more than one.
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
    for (const file of ["state_5.sqlite", "state_5.sqlite-shm"]) {
      const stat = statSync(join(home, file), { bigint: true, throwIfNoEntry: false });
      if (stat === undefined) continue;
      // glibc's dev_t: the kernel's lock table names the device by its major and minor numbers
      const major = ((stat.dev >> 8n) & 0xfffn) | ((stat.dev >> 32n) & ~0xfffn);
      const minor = (stat.dev & 0xffn) | ((stat.dev >> 12n) & ~0xffn);
      if (!held.has(`${major}:${minor}:${stat.ino}`)) continue;
      try { proven.set(realpathSync(home), home); } catch { return null; }
    }
  }
  return proven.size === 1 ? [...proven.values()][0]! : null;
}
