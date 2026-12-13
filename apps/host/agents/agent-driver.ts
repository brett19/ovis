import type { SHELL_AGENT_KINDS } from "../../../packages/hc/agent-identity.ts";
import { sessionHistoryAgent, type SessionHistoryAgent } from "../../../packages/protocol/session-history.ts";
import { AGENT_SOURCES, type AgentCommandSource, type CommandAgent } from "../skills/index.ts";
import { openCodeTuiCommand } from "../skills/opencode.ts";
import { versionReader, type VersionReader } from "./common/agent-version.ts";

export type CommandDataRoute = { agent: "opencode"; kind: "compact" } | { agent: "opencode"; kind: "command"; name: string; text: string }
  | { agent: "codex"; kind: "plan" } | { agent: "omo"; kind: "effort"; level: string };

type ShellLaunch = { readonly shell: true; readonly windows: boolean; readonly effortFile?: true; readonly launcher?: "mod" };
type NativeLaunch = { readonly shell?: false; readonly projectSettings?: true; readonly launcher?: "app-server" };

export interface AgentDriver {
  readonly source: AgentCommandSource | undefined;
  readonly history: SessionHistoryAgent | null;
  readonly readVersion: VersionReader | undefined;
  readonly commandRoute?: (name: string, text: string) => CommandDataRoute | null;
  readonly rewriteCommand?: (text: string) => string;
  readonly backslashContinuesLine?: true;
  readonly model: "claude" | "codex" | "socket" | null;
  readonly terminalModelReason?: (canType: boolean) => string;
  readonly launch: ShellLaunch | NativeLaunch;
}

// herdr names an OmO pane pi. A plain pi has no control socket and falls back to typing.
function omoCommand(name: string, text: string): CommandDataRoute | null {
  const level = /^\/efforts +(\S+) *$/u.exec(text)?.[1];
  return name === "efforts" && level !== undefined ? { agent: "omo", kind: "effort", level } : null;
}

function openCodeCommand(name: string, text: string): CommandDataRoute | null {
  // An @skill goes with the typed text so the TUI can attach it.
  if (/(?:^|\s)@\S/u.test(text)) return null;
  // OpenCode's parseSlashHead preserves everything after the first separator.
  const head = /^\/(\S+)(?:\s([\s\S]*))?$/u.exec(text);
  if (!head || head[1] !== name) return null;
  const argument = head[2] ?? "";
  if (name === "compact") return argument.trim() === "" ? { agent: "opencode", kind: "compact" } : null;
  return openCodeTuiCommand(name) ? null : { agent: "opencode", kind: "command", name, text: argument };
}

type Strategies = Partial<Omit<AgentDriver, "source" | "history" | "readVersion">>;
type ShellKind = (typeof SHELL_AGENT_KINDS)[number];
type Registry = Record<ShellKind, Strategies & { launch: ShellLaunch }>
  & Partial<Record<Exclude<CommandAgent, ShellKind>, Strategies & { launch?: NativeLaunch }>>;

const strategies: Readonly<Record<string, Strategies>> = {
  claude: {
    model: "claude", backslashContinuesLine: true, launch: { projectSettings: true },
    terminalModelReason: (canType) => canType
      ? "Ovis could not read Claude Code's models: pick one in its terminal with /model"
      : "Ovis types /model for Claude Code only on herdr-core: pick one in its terminal",
  },
  codex: {
    model: "codex", launch: { launcher: "app-server" },
    // /compact stays typed. Compacting through the server aborts a turn Ovis may not have heard of yet.
    commandRoute: (name, text) => name === "plan" && /^\/plan\s*$/u.test(text) ? { agent: "codex", kind: "plan" } : null,
  },
  opencode: { commandRoute: openCodeCommand },
  pi: { model: "socket", backslashContinuesLine: true, commandRoute: omoCommand },
  omo: { model: "socket", commandRoute: omoCommand, launch: { shell: true, windows: true } },
  gjc: { launch: { shell: true, windows: true } },
  "dsh-tui": { launch: { shell: true, windows: false, effortFile: true } },
  cmd: { launch: { shell: true, windows: false, launcher: "mod" } },
  omp: {
    rewriteCommand: text => text.trim() === "/model" ? "/switch" : text,
    terminalModelReason: () => "omp lists its models only by refreshing its sign-in: pick one in its terminal with /model",
  },
  copilot: { terminalModelReason: () => "Copilot lists its models only in a new session: pick one in its terminal with /model" },
} satisfies Registry;

export function agentDriver(agent: string | null | undefined): AgentDriver {
  const strategy = agent && Object.hasOwn(strategies, agent) ? strategies[agent] : undefined;
  return {
    model: null, launch: {}, ...strategy,
    source: agent && Object.hasOwn(AGENT_SOURCES, agent) ? AGENT_SOURCES[agent] : undefined,
    history: sessionHistoryAgent(agent),
    readVersion: versionReader(agent),
  };
}
