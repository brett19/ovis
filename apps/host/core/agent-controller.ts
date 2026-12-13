import { AGENT_LABELS } from "../../../packages/hc/agent-identity.ts";
import type { AgentKind } from "../../../packages/protocol/agents.ts";
import type { CreateWorkspaceRequest, PendingMessage, WorkspaceCreated } from "../../../packages/protocol/protocol.ts";
import { agentDriver } from "../agents/agent-driver.ts";
import { mergeCatalogSources } from "../agents/common/catalog-sources.ts";
import { paneContext, resolveAgent } from "../agents/common/pane-context.ts";
import { openCodeFlagVersion, openCodeInstalledVersion } from "../agents/opencode/opencode-service.ts";
import { SHELL_AGENTS, type ShellAgentLocator } from "../agents/shell-agents.ts";
import { agentManifests, agentRename, HerdrError } from "../herdr/client.ts";
import { hcMachine } from "../herdr-core/runtime.ts";
import { requestFault } from "../herdr/worded-errors.ts";
import { paneControl, terminalModelReason, type PaneLane } from "../pane-models/pane-control.ts";
import { agentLaunch } from "../panes/agent-launch.ts";
import { withDataRoutes } from "../panes/command-data-send.ts";
import { rememberPaneCommands, scanPaneCommands } from "../panes/commands.ts";
import { paneConversation, type ConversationPage } from "../panes/conversation.ts";
import { versionSourceOf } from "../panes/pane-agent.ts";
import type { FirstMessageAsk } from "../panes/pending-input.ts";
import { confirmClaudeModelSwitch, handlePromptRequest } from "../panes/prompt.ts";
import type { PromptRequestOptions } from "../panes/prompt-read.ts";
import type { ResumeLock } from "../panes/session-resume.ts";
import { paneProcessRoots, paneTranscript } from "../panes/transcript-paths.ts";
import { capabilities } from "../runtime/capabilities.ts";
import { ovisWriter, promptAgent } from "../terminal/input-ledger.ts";
import { createSubmitText } from "./composer.ts";
import { createPendingDelivery } from "./pending.ts";
import type { NewPane, SessionManager } from "./session-manager.ts";

export type AgentLaunch = NonNullable<CreateWorkspaceRequest["agent"]>;
export interface AgentStores {
  codexHome?: string;
  grokHome?: string;
  museData?: string;
  opencodeDb?: string;
  devinDbPath?: string;
  hermesHome?: string;
  openCodeStateDir?: string;
}

type Composer = Parameters<typeof createSubmitText>[0];
type Pending = Parameters<typeof createPendingDelivery>[0];
type Delivery = Omit<Pending, "options" | "submitText" | "captureLifetime" | "clientSnapshot">
  & Omit<Composer, "options" | "currentLifetime"> & { deliverySnapshot: Pending["clientSnapshot"] };
type Interaction = Required<Pick<PromptRequestOptions, "approvals" | "openCodeState">> & {
  serialize: PaneLane;
  readOnly: boolean;
  claudeTranscript: (paneId: string) => string | null;
  onAnswering?: NonNullable<PromptRequestOptions["onAnswering"]>;
};

interface FirstMessage {
  text: string;
  requester: string | null;
  ask(requester: string | null): FirstMessageAsk;
  queue(paneId: string, text: string, kind: string, requester: FirstMessageAsk, launchedPid: number | null): Promise<PendingMessage>;
}

/** Agent operations for this host. Resolve the occupant for each operation and leave writes in their existing gates. */
export class AgentController {
  constructor(private readonly stores: AgentStores & Composer["options"] & Pending["options"], private readonly shellAgents?: ShellAgentLocator) {}

  /** Both paths use one pane lane and runtime. The queue must read delivery status, without the display's cards. */
  delivery(sessions: SessionManager, { deliverySnapshot, ...input }: Delivery): ReturnType<typeof createPendingDelivery> {
    const submitText = createSubmitText({ ...input, options: this.stores, currentLifetime: sessions.currentHerdrLifetime });
    return createPendingDelivery({
      ...input, options: this.stores, submitText,
      clientSnapshot: deliverySnapshot, captureLifetime: sessions.captureLifetime,
    });
  }

  async available(has: (kind: string) => Promise<boolean>): Promise<AgentKind[]> {
    const kinds = new Set((await agentManifests()).manifests.map((manifest) => manifest.agent));
    const remote = hcMachine() !== null;
    const shellStarted = new Set<string>();
    // A different machine of the core has its own PATH. Only its manifests speak for it.
    if (!remote) {
      if (capabilities().runtime === "herdr") {
        kinds.add("omp");
        kinds.add("claude");
      }
      for (const kind of Object.keys(SHELL_AGENTS)) if (await has(kind)) {
        shellStarted.add(kind);
        kinds.add(kind);
      }
    }
    const agents = await Promise.all([...kinds].map(async kind => ({
      kind, label: AGENT_LABELS[kind] ?? kind,
      ...(!remote && { installed: shellStarted.has(kind) || Bun.which(kind, { PATH: process.env["PATH"] ?? "" }) !== null || await has(kind) }),
    })));
    return agents.sort((left, right) => left.label.localeCompare(right.label) || left.kind.localeCompare(right.kind));
  }

  rename(paneId: string, name: string | null) {
    return agentRename(paneId, name);
  }

  launch(paneId: string, agent: AgentLaunch, launched?: (pid: number) => void, resumeLock?: ResumeLock) {
    return agentLaunch(paneId, agent, launched, this.shellAgents, resumeLock ? { resumeLock } : {});
  }

  /** Track the requesting page before making the pane. The launch may take a minute and the page can leave meanwhile. */
  async open(sessions: SessionManager, target: NewPane, agent?: AgentLaunch, first?: FirstMessage): Promise<WorkspaceCreated> {
    const asked = agent && first ? first.ask(first.requester) : null;
    try {
      const current = sessions.captureLifetime();
      const created = await sessions.create(target);
      if (!agent) return { ...created, agent_started: false };
      const paneId = created.pane_id;
      asked?.at(paneId);
      let pid: number | null = null;
      const launched = await this.launch(paneId, agent, value => { pid = value; });
      if (!first || !asked) return { ...created, ...launched };
      if (!launched.agent_started) return { ...created, ...launched, first_message: null };
      // The first send uses the same pending path and process binding as later messages.
      try {
        if (!current()) throw new HerdrError("connect_failed", "herdr changed while starting the agent");
        const message = await first.queue(paneId, first.text, agent.kind, asked, pid);
        const receipt = { id: message.id, ...(message.state === "held" && message.error ? { held: message.error.code } : {}) };
        return { ...created, ...launched, first_message: receipt };
      } catch (error) {
        console.warn(`first message for ${paneId} not queued: ${error instanceof Error ? error.message : String(error)}`);
        const own = error instanceof HerdrError ? undefined : (error as { code?: unknown } | null)?.code;
        const fault = typeof own === "string" ? { code: own, message: error instanceof Error ? error.message : String(error) } : requestFault(error, "first_message_not_queued");
        return { ...created, ...launched, first_message: { error: fault } };
      }
    } finally {
      asked?.end();
    }
  }

  transcript(paneId: string) {
    const { codexHome, devinDbPath, opencodeDb, hermesHome, grokHome, museData } = this.stores;
    return paneTranscript(paneId, codexHome, undefined, devinDbPath, opencodeDb, hermesHome, grokHome, museData);
  }

  conversation(paneId: string, page: ConversationPage) {
    const { codexHome, devinDbPath, opencodeDb, hermesHome, grokHome, museData } = this.stores;
    return paneConversation(paneId, codexHome, page, devinDbPath, opencodeDb, hermesHome, grokHome, museData);
  }

  commands(agent: string, cwd: string | null, signal: AbortSignal) {
    const version = agent === "opencode" ? openCodeInstalledVersion(this.stores.openCodeStateDir) : undefined;
    return scanPaneCommands(agent, cwd, undefined, version, signal);
  }

  async paneCommands(paneId: string, signal: AbortSignal, began: number) {
    const context = await paneContext(paneId);
    const roots = await paneProcessRoots(paneId, context.agent);
    const { agent } = resolveAgent(context.pane, roots);
    const store = agentDriver(agent).readVersion ? await this.transcript(paneId).then(versionSourceOf, () => null) : null;
    const { version: stored } = resolveAgent(context.pane, roots, store);
    // Without a session the OpenCode service or flags can tell the syntax. An unreadable existing session may be v1.
    const argv = roots.processes?.foreground_processes?.find((entry) => entry.pid === roots.pid)?.argv;
    const { codexHome, openCodeStateDir } = this.stores;
    const version = stored ?? (agent === "opencode" && !context.pane.agent_session ? openCodeInstalledVersion(openCodeStateDir) ?? openCodeFlagVersion(argv) : null);
    const scanned = await scanPaneCommands(agent, context.cwd, { ...roots.omo, environ: roots.environ }, version, signal, began);
    const commands = withDataRoutes(agent, paneId, await mergeCatalogSources(agent, context.pane, context.cwd, scanned, undefined, { codexHome, openCodeStateDir }));
    rememberPaneCommands(context.pane, agent, commands);
    return commands;
  }

  /** A model confirmation must use the same approval hub, transcript, write lane and authority as a card tap. */
  interaction(context: Interaction) {
    const { codexHome, openCodeStateDir } = this.stores;
    const prompt = { ...context, codexHome, openCodeStateDir };
    return {
      prompt: (request: Request, url: URL) => handlePromptRequest(request, url, prompt),
      model: (paneId: string, signal: AbortSignal) => paneControl(paneId, context.serialize,
        (id, label, card) => confirmClaudeModelSwitch({ paneId: id, label, card, signal }, prompt)),
      terminalModelReason,
    };
  }

  async askAgy(paneId: string, text: string, session: string) {
    // A /btw waiting its turn belongs only to the conversation it was asked about.
    const now = await paneTranscript(paneId, this.stores.codexHome).catch(() => null);
    if (now?.source !== "agy-transcript" || !("agy" in now) || now.agy?.session !== session) throw new Error("the pane no longer runs that agy conversation");
    await promptAgent(ovisWriter("http"), paneId, text);
  }
}
