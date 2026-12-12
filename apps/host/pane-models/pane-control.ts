/**
 * The control boundary of a pane: the one place that decides how the chat reaches the agent a terminal pane runs. Where
 * the agent serves a channel into that very process, an action goes there as data (live); where it does not, it is
 * typed into the pane as before (typed); where neither is safe, the chat says so (the terminal).
 *
 * Today it holds the model and the reasoning effort (ModelControl): a Codex on the app server Ovis started for it
 * (approvals/codex.ts: `thread/settings/update`, read back with `thread/read`), else an OmO or pi terminal's control
 * socket (omo-model.ts), else a plain pi's web UI extension (pi-model.ts). Claude Code has neither: it takes its own
 * `/model` typed safely into the pane when herdr-core runs locally (type-command.ts), confirmed from its transcript
 * (claude-model.ts). Any other TUI has none.
 *
 * A live control is bound to what it was resolved for (Binding): the pane's terminal and the thread, socket or process
 * its channel belongs to. A change runs at the pane's write gate like a typed one (terminal/input-ledger.ts
 * `admitted`): it waits out another connection's typing lease, checks its binding there, and is told to the input
 * ledger once, when its request goes. A change whose binding no longer holds sends nothing and is never typed instead.
 */
import { statSync } from "node:fs";
import { servedConnection } from "../approvals/codex.ts";
import { codexDisagrees } from "../panes/command-data-send.ts";
import { omoPaneSocket } from "../panes/omo-pane-socket.ts";
import { paneConversation } from "../panes/conversation.ts";
import { paneGet } from "../herdr/client.ts";
import { admitted, liveRequest, ovisWriter, type Writer } from "../terminal/input-ledger.ts";
import type { HerdrPane } from "../../../packages/protocol/protocol.ts";
import { bridgeState, piForegroundBridge } from "../agents/pi/pi.ts";
import { claudeModelControl, claudeModelList } from "./claude-model.ts";
import { ModelChangeFailed, type ModelControl, type MayWrite } from "./model-control.ts";
import { omoModelControl } from "./omo-model.ts";
import { piModelControl } from "./pi-model.ts";
import { canTypeTerminalCommand, typeTerminalCommand } from "./type-command.ts";

/**
 * What a live control was resolved for: `holds` asks again whether the pane still shows it (its terminal, and the
 * thread, socket or process of its channel), and `lost` is what the user reads when it no longer does.
 */
interface Binding {
  holds(): Promise<boolean>;
  readonly lost: string;
}

/** A control whose requests go as data on a channel of the agent's own, each asking `mayWrite` right before it goes. */
interface LiveControl {
  readonly binding: Binding;
  control(mayWrite: MayWrite): ModelControl;
}

const codexWords: Record<"refused" | "unsent" | "unknown", string> = {
  refused: "Codex refused the change",
  unsent: "Codex shows another conversation in this pane now; change the model in its terminal",
  unknown: "Codex did not answer the change; check its terminal",
};
const AGENT_CHANGED = "The agent in this pane changed: pick again from its list";

/** The same terminal as `pane`, still running `agent` (herdr names an OmO pane `pi`). */
const sameTerminal = (pane: HerdrPane, now: HerdrPane | null, agents: readonly string[]): boolean =>
  now !== null && now.terminal_id === pane.terminal_id && agents.includes(now.agent ?? "");

/** The same terminal as `pane`, running the same session of `agent` as herdr reported it then. */
const sameSession = (pane: HerdrPane, now: HerdrPane | null, agents: readonly string[]): boolean =>
  sameTerminal(pane, now, agents) && JSON.stringify(now!.agent_session ?? null) === JSON.stringify(pane.agent_session ?? null);

/**
 * The file a socket path names now (device, inode and its change time to the nanosecond): a listener made again at the
 * same path is another file, even where the file system gives it the inode number just freed.
 */
const socketFile = (path: string): string | null => {
  try { const { dev, ino, ctimeNs } = statSync(path, { bigint: true }); return `${dev}:${ino}:${ctimeNs}`; } catch { return null; }
};

/**
 * A Codex on the server Ovis started for it, bound to Ovis's connection to that server and the thread the pane shows
 * now: a launch that took the pane's place since, even one resuming the same thread, is another connection.
 */
function codexLive(pane: HerdrPane): LiveControl | null {
  const connection = servedConnection(pane.pane_id);
  const threadId = connection?.status()?.threadId;
  if (connection === null || threadId === undefined || codexDisagrees(pane, threadId)) return null;
  const binding: Binding = {
    holds: async () => {
      if (connection.closed || servedConnection(pane.pane_id) !== connection || connection.status()?.threadId !== threadId) return false;
      const now = await paneGet(pane.pane_id).catch(() => null);
      return sameTerminal(pane, now, ["codex"]) && !codexDisagrees(now!, threadId);
    },
    lost: codexWords.unsent,
  };
  return {
    binding,
    control: (mayWrite) => ({
      read: async () => await binding.holds() ? await connection.modelState() : null,
      change: async (change) => {
        const answer = await connection.changeSettings(threadId, change, mayWrite);
        if (answer !== "applied") throw new ModelChangeFailed(codexWords[answer]);
      },
    }),
  };
}

/**
 * The session file Ovis's pi extension names for the pane's one foreground pi, with that pi's pid, while that pi is
 * still the pane's; null when it names none.
 */
async function piExtensionSession(paneId: string): Promise<{ pid: number; file: string } | null> {
  const bridge = await piForegroundBridge(paneId);
  if (bridge === null) return null;
  const state = await bridgeState(bridge.socket);
  if (state?.pid !== bridge.pid || typeof state.sessionFile !== "string" || state.sessionFile === "") return null;
  return await bridge.still() ? { pid: bridge.pid, file: state.sessionFile } : null;
}

/**
 * An OmO or pi terminal through its control socket, bound to that socket's file, else a plain pi through Ovis's pi
 * extension, bound to its terminal and session: the one herdr reports, or where it reports none, the one the extension
 * names (piModelControl binds the process).
 */
async function socketLive(pane: HerdrPane): Promise<LiveControl | null> {
  const socket = await omoPaneSocket(pane);
  if (socket !== null) {
    const file = socketFile(socket);
    if (file === null) return null;
    // omoPaneSocket asks again for the same terminal and session, and the socket the same process listens on
    return { binding: { holds: async () => await omoPaneSocket(pane) === socket && socketFile(socket) === file, lost: AGENT_CHANGED }, control: (mayWrite) => omoModelControl(socket, mayWrite) };
  }
  if (pane.agent !== "pi") return null;
  // herdr-core names no pi session (pi.ts extensionSessionFile): the session file pi's own extension names stands in
  const named = pane.agent_session === null || pane.agent_session === undefined ? await piExtensionSession(pane.pane_id) : null;
  if ((pane.agent_session === null || pane.agent_session === undefined) && named === null) return null;
  const front = async () => sameSession(pane, await paneGet(pane.pane_id).catch(() => null), ["pi"])
    && (named === null || JSON.stringify(await piExtensionSession(pane.pane_id)) === JSON.stringify(named));
  return {
    binding: { holds: front, lost: AGENT_CHANGED },
    // found again before each call, as long as the pane still shows the same terminal running pi
    control: (mayWrite) => piModelControl(pane.pane_id, async () => await front() ? await piForegroundBridge(pane.pane_id) : null, undefined, mayWrite),
  };
}

/** The pane's input lane (core/input.ts `serialize`): one write into a pane at a time, in the order they came. */
export type PaneLane = <T>(paneId: string, task: () => Promise<T>) => Promise<T>;

/**
 * A live control as the pane's other writers meet it: a change takes its turn in the pane's input lane, is admitted at
 * the pane's write gate as `writer` there, checks its binding, and is told to the input ledger when its request goes
 * (a reply that refuses it after included).
 */
function atTheGate(paneId: string, lane: PaneLane, writer: Writer, live: LiveControl): ModelControl {
  const control = live.control(() => liveRequest(paneId, writer));
  return {
    read: () => control.read(),
    change: async (change) => {
      const lost = await lane(paneId, () => admitted(paneId, writer, async () => await live.binding.holds() ? undefined : live.binding.lost, async () => { await control.change(change); }));
      if (typeof lost === "string") throw new ModelChangeFailed(lost);
    },
  };
}

type ConfirmModelSwitch = (paneId: string, label: string, card: string | null) => Promise<{ card: string; answered: boolean } | null>;

function claudeTerminalControl(paneId: string, confirm: ConfirmModelSwitch | undefined): ModelControl {
  return claudeModelControl({
    offered: () => claudeModelList(),
    ...(confirm && { confirm: (label, card) => confirm(paneId, label, card) }),
    reported: async () => {
      const { metadata } = await paneConversation(paneId, undefined, { prompts: 1 });
      return { model: metadata.model, effort: metadata.reasoning_effort };
    },
    // asked again in the pane's queue (with Claude's box drawn and empty): the pane may have left Claude since it was read
    type: (text) => typeTerminalCommand(paneId, "claude", text, async () => (await paneGet(paneId)).agent === "claude"),
  });
}

/**
 * Why the model of the TUI in a pane with no controls is picked in its terminal, for the agents that have a `/model` of
 * their own but no safe way here to list and confirm it; null for any other.
 */
const IN_TERMINAL: Record<string, string> = {
  // omp's model catalog may refresh its sign-in, which Ovis never starts (conversation.ts)
  omp: "omp lists its models only by refreshing its sign-in: pick one in its terminal with /model",
  copilot: "Copilot lists its models only in a new session: pick one in its terminal with /model",
  claude: "Ovis types /model for Claude Code only on herdr-core: pick one in its terminal",
};
/** where safe typing is available but Claude Code gave Ovis no models to pick from (claude-model.ts) */
const CLAUDE_UNLISTED = "Ovis could not read Claude Code's models: pick one in its terminal with /model";
export async function terminalModelReason(paneId: string): Promise<string | null> {
  const agent = (await paneGet(paneId)).agent ?? "";
  return agent === "claude" && canTypeTerminalCommand() ? CLAUDE_UNLISTED : IN_TERMINAL[agent] ?? null;
}

/**
 * The controls of the agent in terminal pane `paneId`, resolved now, or null where it cannot be asked as data. A live
 * one changes as `writer` in the pane's input `lane`, at its write gate; Claude Code's typed `/model` goes through its
 * own (type-command.ts).
 */
export async function paneControl(paneId: string, lane: PaneLane, confirm?: ConfirmModelSwitch, writer: Writer = ovisWriter("http")): Promise<ModelControl | null> {
  const pane = await paneGet(paneId);
  if (pane.agent === "claude") return canTypeTerminalCommand() ? claudeTerminalControl(paneId, confirm) : null;
  const live = pane.agent === "codex" ? codexLive(pane) : pane.agent === "omo" || pane.agent === "pi" ? await socketLive(pane) : null;
  return live === null ? null : atTheGate(paneId, lane, writer, live);
}
