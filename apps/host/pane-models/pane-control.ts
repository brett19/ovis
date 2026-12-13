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
import { createHmac, randomBytes } from "node:crypto";
import { statSync } from "node:fs";
import { agentDriver } from "../agents/agent-driver.ts";
import { servedConnection, type Connection } from "../approvals/codex.ts";
import { codexDisagrees } from "../panes/command-data-send.ts";
import { omoPaneSocket } from "../panes/omo-pane-socket.ts";
import { paneConversation } from "../panes/conversation.ts";
import { paneGet } from "../herdr/client.ts";
import { admitted, liveRequest, ovisWriter, type Writer } from "../terminal/input-ledger.ts";
import { agentSessionKey, samePaneSession } from "../../../packages/protocol/live-session.ts";
import type { PaneModelVia } from "../../../packages/protocol/pane-model.ts";
import type { HerdrPane } from "../../../packages/protocol/protocol.ts";
import { bridgeState, piForegroundBridge, type PiForegroundBridge } from "../agents/pi/pi.ts";
import { claudeModelControl, claudeModelList } from "./claude-model.ts";
import { AGENT_CHANGED, CHOICE_LOST, ModelChangeFailed, offersChange, type ModelControl, type MayWrite } from "./model-control.ts";
import { omoModelControl } from "./omo-model.ts";
import { piModelControl } from "./pi-model.ts";
import { canTypeTerminalCommand, getTerminal, typeTerminalCommand } from "./type-command.ts";

/**
 * What a live control was resolved for: `holds` asks again whether the pane still shows it (its terminal, and the
 * thread, socket or process of its channel), and `lost` is what the user reads when it no longer does.
 */
interface Binding {
  readonly token: string;
  connected(): boolean;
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

const bindingKey = randomBytes(32);
const launches = new WeakMap<Connection, string>();

function modelBinding(pane: HerdrPane, via: PaneModelVia, ...channel: (string | number | null)[]): string {
  const identity = [pane.pane_id, pane.terminal_id, pane.agent, agentSessionKey(pane.agent_session), via, ...channel];
  return createHmac("sha256", bindingKey).update(JSON.stringify(identity)).digest("base64url");
}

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
  const launch = launches.get(connection) ?? crypto.randomUUID();
  launches.set(connection, launch);
  const connected = () => !connection.closed && servedConnection(pane.pane_id) === connection && connection.status()?.threadId === threadId;
  const binding: Binding = {
    token: modelBinding(pane, "codex", launch, threadId),
    connected,
    holds: async () => samePaneSession(pane, await paneGet(pane.pane_id).catch(() => null)) && connected(),
    lost: codexWords.unsent,
  };
  return {
    binding,
    control: (mayWrite) => ({
      read: refresh => connection.modelState(refresh),
      change: async (change) => {
        const answer = await connection.changeSettings(threadId, change, mayWrite);
        if (answer !== "applied") throw new ModelChangeFailed(codexWords[answer]);
      },
    }),
  };
}

/** Where herdr names no pi session, the extension's session file identifies it. */
async function piExtensionSession(bridge: PiForegroundBridge): Promise<string | null> {
  const state = await bridgeState(bridge.socket);
  return state?.pid === bridge.pid && typeof state.sessionFile === "string" && state.sessionFile !== "" ? state.sessionFile : null;
}

async function socketLive(pane: HerdrPane): Promise<LiveControl | null> {
  const socket = await omoPaneSocket(pane);
  if (socket !== null) {
    const file = socketFile(socket);
    if (file === null) return null;
    const connected = () => socketFile(socket) === file;
    const token = modelBinding(pane, "omo", socket, file);
    // OmO can resume a different session on the same listener. Its get_state names that session when available.
    return {
      binding: { token, connected, holds: async () => await omoPaneSocket(pane) === socket && connected(), lost: AGENT_CHANGED },
      control: (mayWrite) => omoModelControl(socket, mayWrite, (id, path) => modelBinding(pane, "omo", socket, file, id, path)),
    };
  }
  if (pane.agent !== "pi") return null;
  const bridge = await piForegroundBridge(pane.pane_id);
  if (bridge === null) return null;
  const file = socketFile(bridge.socket);
  if (file === null) return null;
  const session = pane.agent_session == null ? await piExtensionSession(bridge) : null;
  if (pane.agent_session == null && session === null) return null;
  const connected = () => socketFile(bridge.socket) === file;
  const holds = async () => samePaneSession(pane, await paneGet(pane.pane_id).catch(() => null))
    && (session === null || await piExtensionSession(bridge) === session) && connected();
  const front = async () => {
    const now = await piForegroundBridge(pane.pane_id);
    return now?.pid === bridge.pid && now.socket === bridge.socket && await holds() ? now : null;
  };
  return {
    binding: { token: modelBinding(pane, "pi", bridge.pid, bridge.socket, file, session), connected, holds, lost: AGENT_CHANGED },
    control: (mayWrite) => piModelControl(pane.pane_id, front, undefined, mayWrite),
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
  const { binding } = live;
  const control = live.control(() => binding.connected() && liveRequest(paneId, writer));
  let shown: string | undefined;
  const read = async (refresh = false) => {
    const state = await control.read(refresh);
    if (state === null || !await binding.holds()) return null;
    const token = state.binding ?? binding.token;
    shown ??= token;
    return token === shown ? { ...state, binding: token } : null;
  };
  return {
    read,
    change: async (change) => {
      const lost = await lane(paneId, () => admitted(paneId, writer, async () => {
        if (!await binding.holds()) return binding.lost;
        if (shown !== undefined) {
          const current = await read(true);
          if (current === null) return binding.lost;
          if (!offersChange(current, change)) return CHOICE_LOST;
        }
        return undefined;
      }, () => control.change(change)));
      if (typeof lost === "string") throw new ModelChangeFailed(lost);
    },
  };
}

type ConfirmModelSwitch = (paneId: string, label: string, card: string | null) => Promise<{ card: string; answered: boolean } | null>;

async function claudeTerminalControl(pane: HerdrPane, confirm: ConfirmModelSwitch | undefined): Promise<ModelControl | null> {
  const paneId = pane.pane_id;
  const terminal = await getTerminal(paneId);
  const pid = terminal?.foreground?.pid;
  if (!terminal || terminal.finished_ms != null || pid === undefined) return null;
  // herdr-core may leave the session unnamed. The transcript distinguishes /resume and /clear in one process.
  let history: string | null = null;
  let shown: string | undefined;
  const token = () => modelBinding(pane, "claude", terminal.created_ms, pid, history);
  const sameHistory = () => shown === undefined || token() === shown;
  const holds = async (now: typeof terminal | null) => now?.foreground?.pid === pid && now.created_ms === terminal.created_ms
    && now.finished_ms == null && samePaneSession(pane, await paneGet(paneId).catch(() => null));
  const control: ModelControl = claudeModelControl({
    offered: () => claudeModelList(),
    ...(confirm && { confirm: async (label, card) => {
      if (!sameHistory() || !await holds(await getTerminal(paneId))) return null;
      return await confirm(paneId, label, card);
    } }),
    reported: async () => {
      history = null;
      const { metadata, history_id } = await paneConversation(paneId, undefined, { prompts: 1 });
      history = history_id;
      return { model: metadata.model, effort: metadata.reasoning_effort };
    },
    // Claude takes only a typed command. Check the choice inside that command's own write gate.
    type: (text, change) => typeTerminalCommand(paneId, "claude", text, async (now) => {
      if (!await holds(now)) return false;
      const state = await control.read();
      return state !== null && sameHistory() && offersChange(state, change);
    }),
  });
  return {
    read: async () => {
      const state = await control.read();
      if (state === null || !await holds(await getTerminal(paneId))) return null;
      const binding = token();
      shown ??= binding;
      return binding === shown ? { ...state, binding } : null;
    },
    change: change => control.change(change),
  };
}

export async function terminalModelReason(paneId: string): Promise<string | null> {
  const driver = agentDriver((await paneGet(paneId)).agent);
  return driver.terminalModelReason?.(canTypeTerminalCommand()) ?? null;
}

/**
 * The controls of the agent in terminal pane `paneId`, resolved now, or null where it cannot be asked as data. A live
 * one changes as `writer` in the pane's input `lane`, at its write gate; Claude Code's typed `/model` goes through its
 * own (type-command.ts).
 */
export async function paneControl(paneId: string, lane: PaneLane, confirm?: ConfirmModelSwitch, writer: Writer = ovisWriter("http")): Promise<ModelControl | null> {
  const pane = await paneGet(paneId);
  const { model } = agentDriver(pane.agent);
  if (model === "claude") return canTypeTerminalCommand() ? await claudeTerminalControl(pane, confirm) : null;
  const live = model === "codex" ? codexLive(pane) : model === "socket" ? await socketLive(pane) : null;
  return live === null ? null : atTheGate(paneId, lane, writer, live);
}
