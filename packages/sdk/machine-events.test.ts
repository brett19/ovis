import { describe, expect, it } from "bun:test";
import { machinePath as webPath, wsEventsPath as webSocketPath } from "../protocol/machines.ts";
import { createNativeClient } from "./core.ts";
import { createOvisClient, machinePath, openOvisEvents, wsEventsPath, type OvisTransport, type OvisWebSocketLike } from "./index.ts";

class Socket implements OvisWebSocketLike {
  readonly CONNECTING = 0;
  readonly OPEN = 1;
  readonly CLOSING = 2;
  readonly CLOSED = 3;
  readyState: number = this.OPEN;
  onopen: OvisWebSocketLike["onopen"] = null;
  onmessage: OvisWebSocketLike["onmessage"] = null;
  onclose: OvisWebSocketLike["onclose"] = null;
  onerror: OvisWebSocketLike["onerror"] = null;
  readonly sent: unknown[] = [];
  constructor(readonly path: string) {}
  send(data: string) { this.sent.push(JSON.parse(data)); }
  receive(frame: object) { this.onmessage?.({ data: JSON.stringify(frame) }); }
  close() { this.readyState = this.CLOSED; }
}

function host() {
  const sockets: Socket[] = [];
  const requested = new EventTarget();
  const requests: { path: string; signal: AbortSignal | null | undefined; reply: (response: Response) => void }[] = [];
  const transport: OvisTransport = {
    openSocket(path) {
      const socket = new Socket(path);
      sockets.push(socket);
      return socket;
    },
    fetch(path, init) {
      return new Promise(resolve => {
        requests.push({ path, signal: init?.signal, reply: resolve });
        requested.dispatchEvent(new Event("fetch"));
      });
    },
  };
  return { transport, sockets, requests, requested };
}

const snapshot = (label: string) => ({
  type: "snapshot",
  snapshot: { panes: [{ pane_id: "other", label: "private" }, { pane_id: "p", label }], agents: [{ pane_id: "other" }] },
});
const delta = (text: string) => ({ type: "conversation-delta", pane_id: "p", delta: text });

describe("machine routing", () => {
  it("keeps queries, scopes a path once and leaves the machine manager alone", () => {
    const path = "/api/machines/pc/session/passive?arg=%2F&more=a+b";
    expect(machinePath("/api/session/passive?arg=%2F&more=a+b", "pc")).toBe(path);
    expect(webPath("pc", "session/passive?arg=%2F&more=a+b")).toBe(path);
    for (const scoped of [path, "/api/machines", "/api/machines?compact=1", "/ws", "/assets/x"]) {
      expect(machinePath(scoped, "pc")).toBe(scoped);
    }
    expect(webPath("local", "pane/read")).toBe("/api/pane/read");
    expect(webPath("my pc/a+b", "pane/read")).toBe("/api/machines/my%20pc%2Fa%2Bb/pane/read");
    expect(webSocketPath("my pc/a+b", "mac-app")).toBe("/ws?machine_id=my%20pc%2Fa%2Bb&surface=mac-app");
    expect(webSocketPath("local", "browser")).toBe("/ws?machine_id=local&surface=browser");
    expect(wsEventsPath("local")).toBe("/ws");
    expect(wsEventsPath("pc")).toBe("/ws?machine_id=pc");
    expect(() => openOvisEvents(host().transport, "my pc/a+b")).toThrow();
  });
});

describe("pane events", () => {
  it("isolates the same pane id on different machines and scopes disposal to its owner", async () => {
    const { transport, sockets, requests } = host();
    await using root = createOvisClient({ transport });
    const remote = root.machine("east");
    const local = root.sessions.get("p").events({ maxQueue: 2 })[Symbol.asyncIterator]();
    const east = remote.sessions.get("p").events({ maxQueue: 2 })[Symbol.asyncIterator]();
    const sibling = root.machine("east").events()[Symbol.asyncIterator]();
    const localWs = sockets[0]!, eastWs = sockets[1]!;
    expect(sockets.map(ws => ws.path)).toEqual(["/ws", "/ws?machine_id=east", "/ws?machine_id=east"]);
    eastWs.receive({ type: "features", features: ["conversation-watch-detached", "prompt-watch"], connection: "east-1" });
    for (let i = 0; i < 5; i++) eastWs.receive({ type: "pending-messages", pane_id: "other", messages: [{ text: "private" }] });
    eastWs.receive(delta("before"));
    eastWs.receive(snapshot("east"));
    localWs.receive({ ...snapshot("local"), features: ["conversation-watch"] });
    expect((await east.next()).value).toEqual({
      kind: "snapshot", pane: { pane_id: "p", label: "east" },
      features: ["conversation-watch-detached", "prompt-watch"], connection: "east-1",
    });
    expect((await local.next()).value).toEqual({ kind: "snapshot", pane: { pane_id: "p", label: "local" }, features: ["conversation-watch"] });
    expect((await east.next()).value).toEqual({ kind: "frame", frame: delta("before") });
    expect(eastWs.sent).toEqual([
      { type: "role", mode: "observe" },
      { type: "conversation-watch", enabled: true, detached: true, pane_id: "p" },
      { type: "prompt-watch", enabled: true, pane_id: "p" },
    ]);
    expect(localWs.sent).toEqual([{ type: "role", mode: "observe" }]);
    eastWs.receive({ type: "role-ack", mode: "observe" });
    eastWs.receive({ type: "machine-message", machine_id: "west", message: delta("foreign") });
    eastWs.receive({ type: "conversation-changed", pane_id: "other", signature: "private" });
    eastWs.receive(delta("east"));
    localWs.receive(delta("local"));
    expect((await east.next()).value).toEqual({ kind: "frame", frame: delta("east") });
    expect((await local.next()).value).toEqual({ kind: "frame", frame: delta("local") });
    expect(requests).toHaveLength(0);
    const waiting = east.next();
    await remote.close();
    expect((await waiting).done).toBe(true);
    expect(sockets.map(ws => ws.readyState)).toEqual([1, 3, 1]);
    await root.close();
    expect((await sibling.next()).done).toBe(true);
    expect((await local.next()).done).toBe(true);
    expect(sockets.map(ws => ws.readyState)).toEqual([3, 3, 3]);
  });

  it("preserves the opening snapshot through an early burst and waits for the scoped passive resync before later frames", async () => {
    const { transport, sockets, requests } = host();
    const pc = createNativeClient({ transport }, "west");
    await using events = pc.sessions.get("p").events({ maxQueue: 2 });
    const iter = events[Symbol.asyncIterator]();
    const socket = sockets[0]!;
    for (let i = 0; i < 4; i++) socket.receive(delta("lost"));
    socket.receive(snapshot("opening"));
    expect((await iter.next()).value).toEqual({ kind: "snapshot", pane: { pane_id: "p", label: "opening" } });
    expect((await iter.next()).value).toEqual({ kind: "missed", dropped: 4 });
    const waiting = iter.next();
    socket.receive(delta("after"));
    expect(requests.map(r => r.path)).toEqual(["/api/machines/west/session/passive"]);
    requests[0]!.reply(Response.json({ snapshot: { panes: [{ pane_id: "other" }] } }));
    expect((await waiting).value).toEqual({ kind: "snapshot", pane: null });
    expect((await iter.next()).value).toEqual({ kind: "frame", frame: delta("after") });
    await iter.return?.();
    expect(socket.readyState).toBe(socket.CLOSED);
  });

  it("refreshes the selected pane after moves, runtime loss and changes to the remote roster", async () => {
    const { transport, requests, sockets, requested } = host();
    const live = createNativeClient({ transport }, "west").sessions.get("p");
    await using events = live.events();
    const iter = events[Symbol.asyncIterator]();
    const socket = sockets[0]!;
    socket.receive(snapshot("before"));
    expect((await iter.next()).value).toMatchObject({ pane: { label: "before" } });
    socket.receive({ type: "pane-moved", from: "x", to: "y" });
    expect(requests).toHaveLength(0);
    for (const change of [
      { type: "pane-moved", from: "p", to: "moved" },
      { type: "terminals-lost" },
      { type: "session-changed" },
    ]) {
      socket.receive(change);
      const request = requests.shift()!;
      expect(request.path).toBe("/api/machines/west/session/passive");
      request.reply(Response.json({ snapshot: { panes: [{ pane_id: "moved" }] } }));
      expect((await iter.next()).value).toEqual({ kind: "snapshot", pane: null });
    }
    socket.receive({ type: "pane-moved", from: "other", to: "p" });
    const stale = requests.shift()!;
    socket.receive(delta("old agent"));
    socket.receive({ type: "terminals-lost" });
    socket.receive({ type: "session-changed" });
    expect((await iter.next()).value).toEqual({ kind: "missed", dropped: 1 });
    expect(requests).toHaveLength(0);
    const nextRead = new Promise<void>(resolve => requested.addEventListener("fetch", () => resolve(), { once: true }));
    stale.reply(Response.json(snapshot("stale")));
    await nextRead;
    expect(requests).toHaveLength(1);
    requests[0]!.reply(Response.json(snapshot("new")));
    expect((await iter.next()).value).toMatchObject({ pane: { label: "new" } });
    socket.receive(delta("new agent"));
    expect((await iter.next()).value).toEqual({ kind: "frame", frame: delta("new agent") });
  });

  it("cancels a stale resync when a socket snapshot wins, then ignores late replies and callbacks on abort", async () => {
    const { transport, sockets, requests } = host();
    const control = new AbortController();
    await using events = openOvisEvents(transport, "west", { maxQueue: 2, signal: control.signal });
    const iter = events[Symbol.asyncIterator]();
    const socket = sockets[0]!;
    const lateMessage = socket.onmessage!;
    socket.receive(snapshot("opening"));
    for (let i = 0; i < 3; i++) socket.receive(delta("lost"));
    expect((await iter.next()).value).toMatchObject({ kind: "snapshot", snapshot: snapshot("opening").snapshot });
    expect((await iter.next()).value).toEqual({ kind: "missed", dropped: 3 });
    socket.receive(snapshot("newer"));
    expect(requests[0]!.signal?.aborted).toBe(true);
    requests[0]!.reply(Response.json(snapshot("stale")));
    expect((await iter.next()).value).toMatchObject({ kind: "snapshot", snapshot: snapshot("newer").snapshot });
    for (let i = 0; i < 3; i++) socket.receive(delta("lost"));
    expect((await iter.next()).value).toEqual({ kind: "missed", dropped: 3 });
    const waiting = iter.next();
    control.abort();
    expect(requests[1]!.signal?.aborted).toBe(true);
    requests[1]!.reply(Response.json(snapshot("late")));
    lateMessage({ data: JSON.stringify(snapshot("late")) });
    expect((await waiting).done).toBe(true);
    expect((await iter.next()).done).toBe(true);
    expect(socket.readyState).toBe(socket.CLOSED);
  });
});
