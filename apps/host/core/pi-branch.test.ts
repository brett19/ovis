import { afterEach, expect, it, mock, spyOn } from "bun:test";
import { EventEmitter } from "node:events";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PI_ASK_BRIDGE_DIRECTORY, PI_ASK_EVENTS } from "../../../packages/protocol/pi-ask-bridge.ts";
import type { HerdrPane, ServerMessage, SessionSnapshot } from "../../../packages/protocol/protocol.ts";
import { answerPiAskUser, bindPiAsk, piAskUserPrompt } from "../agents/pi/pi-ask-bridge.ts";
import * as pi from "../agents/pi/pi.ts";
import * as client from "../herdr/client.ts";
import { createPiAskBridge } from "../integrations/pi-ask.ts";
import { paneConversation, toolOutput } from "../panes/conversation.ts";
import { conversationImage } from "../panes/transcript-images.ts";
import * as birth from "../platform/process-start.ts";
import { connectionData, type Client } from "./connections.ts";
import { createPendingDelivery } from "./pending.ts";

const unix = it.skipIf(process.platform === "win32");
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  mock.restore();
  for (const finish of cleanup.splice(0)) await finish();
});
const line = (entry: unknown) => JSON.stringify(entry) + "\n";
const message = (id: string, parentId: string | null, role: string) =>
  ({ type: "message", id, parentId, message: { role, content: [{ type: "text", text: id }] } });

async function fixture() {
  const root = mkdtempSync(join(tmpdir(), "pb-"));
  mkdirSync(join(root, "sessions"));
  const path = join(root, "sessions", "test.jsonl");
  const bus = new EventEmitter();
  const bridge = createPiAskBridge({
    socketPath: join(root, PI_ASK_BRIDGE_DIRECTORY, "41001.sock"), pid: 41001,
    events: {
      on(key, cb) { bus.on(key, cb); return () => bus.off(key, cb); },
      emit(key, data) { bus.emit(key, data); },
    },
  });
  cleanup.push(async () => { await bridge.stop(); rmSync(root, { recursive: true, force: true }); });
  const prompt = message("prompt", null, "user");
  const a = message("A", "prompt", "assistant"), b = message("B", "prompt", "assistant");
  writeFileSync(path, [{ type: "session", version: 3, id: "header" }, prompt, a, b].map(line).join(""));
  let branch: Array<{ id: string }> = [];
  const select = async (...entries: Array<{ id: string }>) => {
    branch = entries.length ? [prompt, ...entries] : [];
    await bridge.start({ hasUI: true, sessionManager: { getSessionFile: () => path, getBranch: () => branch } });
  };
  await select(a);
  const processes = [{ pid: 41001, name: "pi", argv: ["pi"] }];
  const pane: HerdrPane = {
    pane_id: "p", terminal_id: "p", tab_id: "t", workspace_id: "w", focused: true, revision: 1,
    agent: "pi", cwd: root, agent_status: "working", agent_session: { agent: "pi", source: "herdr:pi", kind: "path", value: path },
  };
  const snapshot = async () => ({ panes: [{ ...pane }], agents: [{ ...pane }] }) as unknown as SessionSnapshot;
  spyOn(client, "sessionSnapshot").mockImplementation(snapshot);
  spyOn(birth, "processStartedAtAsync").mockResolvedValue(1000);
  spyOn(client, "paneProcessInfo").mockResolvedValue({ pane_id: "p", shell_pid: 41000, foreground_processes: processes });
  const resolve = pi.piTranscriptPath;
  const f = { a, b, path, bus, select, pane, snapshot, leaf: () => branch.at(-1)?.id,
    add: (entry: { id: string }) => branch.push(entry), after: async () => {}, checked: false };
  spyOn(pi, "piTranscriptPath").mockImplementation(async (id, dir, opts) => {
    const found = await resolve(id, dir, {
      ...opts, agent: pane, processes, environOf: () => [`PI_CODING_AGENT_DIR=${root}`],
      processesAfter: async () => { await f.after(); return processes; },
    });
    if (opts?.confirmExtensionSession && pane.agent_status === "idle") f.checked = true;
    return found;
  });
  return f;
}

unix.each(["paste", "Enter", "ABA", "active receipt", "abandoned receipt", "early switch", "during paste",
  "admission", "admission ABA", "cold", "connected paste", "connected Enter", "connected Enter ABA",
  "immediate admission", "immediate connected paste", "immediate connected Enter", "immediate stable", "immediate cold"])(
  "queued Pi %s", async (mode) => {
    const f = await fixture();
    const immediate = mode.startsWith("immediate");
    if (mode.endsWith("cold")) await f.select();
    const writes: string[] = [], frames: ServerMessage[] = [];
    const owner = {
      data: connectionData({ deviceId: undefined, readOnly: false }), getBufferedAmount: () => 0,
      send(value: string) { frames.push(JSON.parse(value)); return 1; },
    } as unknown as Client;
    owner.data.attached.set("p", { keepSize: false });
    const facts = { attached: true, origin: true, sameAttachment: true, samePty: true, sameClaim: true,
      claimed: true, member: true, ready: true, held: false, currentHeld: false, mirror: false, cols: 120 };
    let tail: Promise<unknown> = Promise.resolve();
    const serialize = <T>(_pane: string, task: () => T | Promise<T>) => {
      const run = tail.catch(() => {}).then(task);
      tail = run;
      return run;
    };
    const delivery = createPendingDelivery({
      options: { submitDelayMs: 0 }, clients: new Set([owner]), attachments: new Map(),
      sight: (() => ({ facts: () => facts, write: () => {} })) as unknown as Parameters<typeof createPendingDelivery>[0]["sight"],
      serialize, lastTyped: new Map(), submitText: async () => { writes.push("unpinned composer"); }, authorizeSocket: () => {}, clientSnapshot: f.snapshot,
      omo: { sessionOf: () => null }, SUBMIT_DEADLINE_MS: 45000, SUBMIT_DELAY_MS: 0, TYPED_SETTLE_MS: 0,
    });
    let switched = false;
    const navigate = async () => {
      switched = true;
      await f.select(f.b);
      if (mode.endsWith("ABA")) await f.select(f.a);
    };
    spyOn(client, "paneRead").mockImplementation(async () => {
      if (!switched && f.checked && (mode === "paste" && !writes.length || (mode === "Enter" || mode === "ABA") && writes.length === 1)) {
        await navigate();
      }
      f.checked = false;
      return { text: "" } as Awaited<ReturnType<typeof client.paneRead>>;
    });
    const permit = async (guard?: () => boolean, confirm?: () => Promise<boolean>) => {
      if ((confirm && !await confirm()) || (guard && !guard())) throw new client.HerdrError("cancelled", "refused");
    };
    spyOn(client, "paneSendText").mockImplementation(async (_pane, _text, _socket, guard, confirm) => {
      if (mode.includes("connected paste")) await navigate();
      await permit(guard, confirm);
      writes.push(`paste:${f.leaf()}`);
      if (mode === "during paste") await f.select(f.b);
    });
    spyOn(client, "paneSendKeys").mockImplementation(async (_pane, keys, _socket, guard, confirm) => {
      if (mode.includes("connected Enter")) await navigate();
      await permit(guard, confirm);
      writes.push(`${keys.join(",")}:${f.leaf()}`);
      if (mode.endsWith("receipt")) {
        const live = mode === "active receipt";
        const entry = message("FOLLOWUP", live ? "A" : "B", "user");
        appendFileSync(f.path, line(entry));
        if (live) f.add(entry);
      }
    });
    if (mode.includes("admission") || mode.endsWith("cold")) {
      const gate = Promise.withResolvers<void>();
      tail = gate.promise;
      const pending = delivery.pendingFrames.submit(owner, { type: "submit", id: 1, pane_id: "p", text: "FOLLOWUP",
        payload: "FOLLOWUP", delivery: immediate ? "immediate" : "queue" });
      // A socket round-trip lets the pre-lane selection settle while the serialized writer is blocked.
      await pi.piTranscriptPath("p", undefined, { confirmExtensionSession: true });
      await navigate();
      gate.resolve();
      await pending;
    } else {
      await delivery.pendingFrames.submit(owner, { type: "submit", id: 1, pane_id: "p", text: "FOLLOWUP",
        payload: "FOLLOWUP", delivery: immediate ? "immediate" : "queue" });
      if (!immediate) expect(delivery.pending.list(owner, "p")[0]?.state).toBe("queued");
    }
    if (mode === "early switch") await f.select(f.b);
    f.pane.agent_status = "idle";
    delivery.pending.status("p", "idle");
    delivery.drainPending("p");
    await serialize("p", () => {});
    await serialize("p", () => {});
    if (mode.endsWith("receipt") || mode === "immediate stable") {
      expect(writes).toEqual(["paste:A", "Enter:A"]);
      const outcomes = frames.flatMap(frame => frame.type === "pending-messages" ? (frame.removed ?? []).map(x => x.outcome) : []);
      expect(outcomes.includes("consumed")).toBe(mode === "active receipt");
    } else {
      if (mode !== "early switch" && mode !== "during paste") expect(switched).toBe(true);
      expect(writes).toEqual(mode.includes("Enter") || mode === "ABA" || mode === "during paste" ? ["paste:A"] : []);
    }
  },
);

unix("Chat switch during foreground check of final lookup", async () => {
  const f = await fixture();
  let reads = 0;
  f.after = async () => { if (++reads === 2) await f.select(f.b); };
  const page = await paneConversation("p");
  expect(page.turns.at(-1)?.parts.at(-1)).toMatchObject({ text: "B" });
});

unix("Chat expanded tool output follows the selected leaf", async () => {
  const f = await fixture();
  const call = { type: "message", id: "call", parentId: "A", message: { role: "assistant", stopReason: "toolUse",
    content: [{ type: "toolCall", id: "read1", name: "read", arguments: { path: "demo" } }] } };
  const result = { type: "message", id: "result", parentId: "call", message: {
    role: "toolResult", toolCallId: "read1", toolName: "read", content: [
      { type: "text", text: "selected output" }, { type: "image", mimeType: "image/png", data: "iVBORw0KGgoAAAAN" },
    ],
  } };
  appendFileSync(f.path, [call, result, message("other", "B", "assistant")].map(line).join(""));
  await f.select(f.a, call, result);
  await paneConversation("p");
  expect(await toolOutput("p", "read1")).toBe("selected output");
  expect((await conversationImage("p", "pi:read1:0"))?.mediaType).toBe("image/png");
  await f.select(f.b);
  expect(await toolOutput("p", "read1")).toBeNull();
  expect(await conversationImage("p", "pi:read1:0")).toBeNull();
});

unix("A-B-A and replay of identical started event invalidates the old Pi card", async () => {
  const f = await fixture();
  const call = { type: "message", id: "open", parentId: "A", message: { role: "assistant", stopReason: "toolUse",
    content: [{ type: "toolCall", id: "ask1", name: "ask_user" }] } };
  appendFileSync(f.path, line(call));
  await f.select(f.a, call);
  const started = { version: 1, flowId: "form", createdAt: 111, toolCallId: "ask1", source: "tool",
    questions: [{ id: "q", prompt: "Proceed?", options: [{ value: "yes", label: "Yes" }] }] };
  f.bus.emit(PI_ASK_EVENTS.started, started);
  const transcript = await pi.piTranscriptPath("p");
  const bound = transcript && "path" in transcript && await bindPiAsk("p", transcript);
  if (!bound) throw new Error("Missing Pi card");
  const card = piAskUserPrompt("p", f.path, bound);
  await f.select(f.b);
  await f.select(f.a, call);
  f.bus.emit(PI_ASK_EVENTS.started, started);
  const sent: unknown[] = [];
  f.bus.on(PI_ASK_EVENTS.submit, ({ requestId, response }) => {
    sent.push(response);
    f.bus.emit(PI_ASK_EVENTS.submitResult, { requestId, ok: true });
  });
  const reply = await answerPiAskUser("p", card, { pane_id: "p", prompt_id: card.id, option_index: 0 }, new AbortController().signal);
  expect(sent).toEqual([]);
  expect(reply.response.status).toBe(409);
  // The switch could also occur after the host's rebind but before the socket receives the request.
  const submit = async (generation: string) => (await fetch("http://localhost/v1/submit", {
    unix: bound.socket, method: "POST", body: JSON.stringify({
      flowId: started.flowId, createdAt: started.createdAt, sessionFile: bound.sessionFile, generation, response: { kind: "cancel" },
    }),
  })).json();
  expect(await submit(bound.generation)).toMatchObject({ ok: false, error: "flow_not_found" });
  expect(sent).toEqual([]);
  const current = await pi.piTranscriptPath("p");
  if (!current || !("path" in current) || !current.selection) throw new Error("Missing live selection");
  expect(await submit(current.selection.generation)).toEqual({ ok: true });
  expect(sent).toEqual([{ kind: "cancel" }]);
});
