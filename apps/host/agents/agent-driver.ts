import type { SHELL_AGENT_KINDS } from "../../../packages/hc/agent-identity.ts";
import type { HerdrPane } from "../../../packages/protocol/protocol.ts";
import type { SessionHistoryAgent } from "../../../packages/protocol/session-history.ts";
import { claudeApprovals } from "../approvals/claude.ts";
import { cmdApprovals, cmdLauncher } from "../approvals/cmd.ts";
import type { CodexServers } from "../approvals/codex-servers.ts";
import { copilotApprovals } from "../approvals/copilot.ts";
import type { ApprovalAdapter, ApprovalHub } from "../approvals/hub.ts";
import { omoApprovals } from "../approvals/omo.ts";
import { ompApprovals } from "../approvals/omp.ts";
import { piApprovals } from "../approvals/pi.ts";
import { parsePrompt } from "../dialogs/live.ts";
import type { OmoAsk, ParsedPrompt } from "../dialogs/shared.ts";
import { AGENT_SOURCES, type AgentCommandSource, type CommandAgent } from "../skills/index.ts";
import { codexModel, socketModel, type ModelHost } from "./agent-model.ts";
import { pageReaders, streamReaders, type StreamReader } from "./agent-transcript.ts";
import { parseClaudeSuggestion } from "./claude/claude-input.ts";
import { agentStartArgs } from "./claude/claude-settings-file.ts";
import { codexCommands, codexTakesAsData, sendCodexTextAsData } from "./codex/codex-send.ts";
import { versionReader, type VersionReader } from "./common/agent-version.ts";
import type { CommandDataRoute, DataSent, TextSent } from "./common/command-driver.ts";
import { ConversationUnavailable, type StreamSource } from "./common/conversation-shared.ts";
import type { ModelControl } from "./common/model-control.ts";
import { sessionResume } from "./common/resume.ts";
import { startDshTui } from "./dsh/dsh-launch.ts";
import { omoCommand, sendOmoCommand } from "./omo/omo-send.ts";
import { parseGjcSuggestion, parseOmpSuggestion } from "./omp/omp-input.ts";
import { openCodeCommand, sendOpenCodeCommand, type OpenCodeCommandContext } from "./opencode/opencode-send.ts";

type Launcher = { program: string; abandon(): void };
interface ShellLaunch {
  readonly shell: true;
  readonly windows: boolean;
  readonly start?: typeof startDshTui;
  readonly mod?: (hub: ApprovalHub, paneId: string, executable: string, args: string[] | undefined, plain: string[] | undefined) => Launcher | undefined;
}
interface NativeLaunch {
  readonly shell?: false;
  readonly projectSettings?: true;
  readonly args?: typeof agentStartArgs;
  readonly program?: (servers: CodexServers, paneId: string, args: string[] | undefined, version: string | null) => Launcher | undefined;
}

interface CommandDriver {
  route(name: string, text: string): CommandDataRoute | null;
  offers?(paneId: string, name: string): boolean;
  send(context: OpenCodeCommandContext & { omoSocket(): Promise<string | null> }, route: CommandDataRoute): Promise<DataSent | null>;
}

interface PromptDriver {
  parse(screen: string, ask: OmoAsk | null, trusted: boolean, open: OmoAsk[], sent: string | null, working: boolean): ParsedPrompt | null;
  suggestion?: (ansi: string) => string | null;
  owns?: (responder: string | undefined) => boolean;
}

function dialogs(agent: string, options: Omit<PromptDriver, "parse"> = {}): PromptDriver {
  return {
    ...options,
    parse: (screen, ask, trusted, open, sent, working) => parsePrompt(agent, screen, ask, trusted, open, sent, working),
  };
}

/** Only these agents' own responders prove the dialog belongs to them. */
function ownDialogs(agent: string): PromptDriver {
  return dialogs(agent, { owns: responder => responder?.startsWith(`${agent}-`) === true });
}

/** An absent operation leaves the pane on its normal terminal path. No driver owns the input lane or PTY. */
export interface AgentDriver {
  readonly source: AgentCommandSource | undefined;
  readonly readVersion: VersionReader | undefined;
  readonly commands?: CommandDriver;
  readonly text?: {
    accepts(text: string, sent: string): boolean;
    send(pane: HerdrPane, text: string, mayWrite: () => boolean, clientId?: string): Promise<TextSent | null>;
  };
  readonly rewriteCommand?: (text: string) => string;
  readonly backslashContinuesLine?: true;
  readonly model?: (pane: HerdrPane, host: ModelHost) => ModelControl | null | Promise<ModelControl | null>;
  readonly terminalModelReason?: (canType: boolean) => string;
  readonly launch: ShellLaunch | NativeLaunch;
  readonly resume?: ReturnType<typeof sessionResume>;
  readonly approval?: ApprovalAdapter;
  readonly prompt?: PromptDriver;
  readonly stream?: StreamReader;
  readonly page?: (typeof pageReaders)[keyof typeof pageReaders];
}

type ShellKind = (typeof SHELL_AGENT_KINDS)[number];
type DriverKind = CommandAgent | ShellKind | keyof typeof streamReaders | Exclude<keyof typeof pageReaders, "dsh">;
type Registration = Omit<AgentDriver, "source" | "readVersion" | "launch"> & { launch?: NativeLaunch | ShellLaunch };
type Registry = {
  [K in DriverKind]: Registration
    & (K extends ShellKind ? { launch: ShellLaunch } : { launch?: NativeLaunch })
    & (K extends SessionHistoryAgent ? { resume: ReturnType<typeof sessionResume> } : { resume?: never })
    & (K extends keyof typeof streamReaders ? { stream: StreamReader } : { stream?: never })
    & (K extends keyof typeof pageReaders ? { page: (typeof pageReaders)[K] } : {});
};

const omoCommands = { route: omoCommand, send: sendOmoCommand };
const drivers = {
  claude: {
    approval: claudeApprovals, prompt: dialogs("claude", { suggestion: parseClaudeSuggestion }),
    stream: streamReaders.claude, resume: sessionResume("claude", "-r"),
    model: (_pane, host) => host.claude(), backslashContinuesLine: true, launch: { projectSettings: true, args: agentStartArgs },
    terminalModelReason: (canType) => canType
      ? "Ovis could not read Claude Code's models: pick one in its terminal with /model"
      : "Ovis types /model for Claude Code only on herdr-core: pick one in its terminal",
  },
  codex: {
    model: codexModel, commands: codexCommands, text: { accepts: codexTakesAsData, send: sendCodexTextAsData },
    prompt: dialogs("codex"), stream: streamReaders.codex, resume: sessionResume("codex"),
    launch: { program(servers, paneId, args, version) {
      const program = servers.launch(paneId, args, version);
      return program == null ? undefined : { program, abandon: () => servers.abandon(paneId, program) };
    } },
  },
  pi: {
    model: socketModel, backslashContinuesLine: true, commands: omoCommands, approval: piApprovals,
    prompt: dialogs("pi"), stream: streamReaders.pi, resume: sessionResume("pi"),
  },
  omo: {
    model: socketModel, commands: omoCommands, approval: omoApprovals, launch: { shell: true, windows: true },
    prompt: dialogs("omo"), stream: streamReaders.omo, resume: sessionResume("omo", "--session"),
  },
  omp: {
    approval: ompApprovals, prompt: dialogs("omp", { suggestion: parseOmpSuggestion }),
    stream: streamReaders.omp, resume: sessionResume("omp", "-r"),
    rewriteCommand: text => text.trim() === "/model" ? "/switch" : text,
    terminalModelReason: () => "omp lists its models only by refreshing its sign-in: pick one in its terminal with /model",
  },
  copilot: {
    approval: copilotApprovals, prompt: dialogs("copilot"), stream: streamReaders.copilot,
    terminalModelReason: () => "Copilot lists its models only in a new session: pick one in its terminal with /model",
  },
  cmd: {
    approval: cmdApprovals, prompt: dialogs("cmd"), stream: streamReaders.cmd, resume: sessionResume("cmd"),
    launch: { shell: true, windows: false, mod(hub, paneId, executable, args, plain) {
      if (args?.[0] !== "--mod" || !args[1] || args.length !== (plain?.length ?? 0) + 2) return undefined;
      return { program: cmdLauncher(args[1], executable, plain ?? []), abandon: () => hub.forget(paneId) };
    } },
  },
  gjc: {
    launch: { shell: true, windows: true }, prompt: dialogs("gjc", { suggestion: parseGjcSuggestion }),
    stream: streamReaders.gjc, resume: sessionResume("gjc"),
  },
  "dsh-tui": { launch: { shell: true, windows: false, start: startDshTui }, prompt: dialogs("dsh-tui"), page: pageReaders.dsh },
  opencode: {
    commands: { route: openCodeCommand, send: sendOpenCodeCommand }, prompt: dialogs("opencode"),
    page: pageReaders.opencode, resume: sessionResume("opencode"),
  },
  devin: { prompt: ownDialogs("devin"), page: pageReaders.devin, resume: sessionResume("devin") },
  hermes: { prompt: dialogs("hermes"), page: pageReaders.hermes, resume: sessionResume("hermes") },
  grok: { stream: streamReaders.grok, resume: sessionResume("grok") },
  agy: { prompt: ownDialogs("agy"), stream: streamReaders.agy, resume: sessionResume("agy") },
  letta: { prompt: ownDialogs("letta"), stream: streamReaders.letta },
  kiro: { prompt: ownDialogs("kiro"), page: pageReaders.kiro },
  kimi: { stream: streamReaders.kimi },
  muse: { stream: streamReaders.muse },
} satisfies Registry;

const registrations: Readonly<Record<string, Registration>> = drivers;

export function agentDriver<K extends keyof typeof drivers>(agent: K): AgentDriver & (typeof drivers)[K];
export function agentDriver(agent: string | null | undefined): AgentDriver;
export function agentDriver(agent: string | null | undefined): AgentDriver {
  const driver = agent && Object.hasOwn(registrations, agent) ? registrations[agent] : undefined;
  return {
    launch: {}, ...driver,
    source: agent && Object.hasOwn(AGENT_SOURCES, agent) ? AGENT_SOURCES[agent] : undefined,
    readVersion: versionReader(agent),
  };
}

/** For the hub and drift checks. A driver supplies its hook exactly once. */
export const driverApprovals: readonly ApprovalAdapter[] = Object.values(registrations).flatMap(driver => driver.approval ?? []);

export function transcriptReader(source: StreamSource): StreamReader {
  const reader = agentDriver(source.slice(0, -"-transcript".length)).stream;
  if (!reader) throw new ConversationUnavailable("no_recognized_transcript");
  return reader;
}
