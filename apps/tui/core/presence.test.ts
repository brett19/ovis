import { afterEach, describe, expect, it } from "bun:test";
import { PRESENCE_HEARTBEAT_MS, type PresenceReport } from "../../../packages/protocol/screen-presence.ts";
import { demo } from "../testing/fixtures/demo.ts";
import { Run } from "../testing/run.ts";
import { ovisServer, type ServerAnswer } from "./ovis-server.ts";
import { Presence } from "./presence.ts";

/** A server that records every presence report, and settles `when(met)` once `met` holds after a report. */
function recording() {
  const reports: PresenceReport[] = [];
  const waiting: { met: () => boolean; go: () => void }[] = [];
  const heard = () => {
    for (const waiter of [...waiting]) if (waiter.met()) { waiting.splice(waiting.indexOf(waiter), 1); waiter.go(); }
  };
  const server = {
    reportPresence: async (report: PresenceReport): Promise<ServerAnswer<true>> => { reports.push(report); heard(); return { ok: true, value: true }; },
  };
  const when = (met: () => boolean) => new Promise<void>((go) => { if (met()) go(); else waiting.push({ met, go }); });
  return { reports, server, when };
}

const sets = (reports: readonly PresenceReport[]) => reports.map(({ panes }) => [...panes].sort());

describe("the screen's presence", () => {
  it("tells the whole set on each change, again at each heartbeat while it shows any terminal, and nothing at quit after the empty set", async () => {
    const { reports, server, when } = recording();
    let now = 0;
    const presence = new Presence({ server, core: async () => "c1", now: () => now, screen: "s1" });
    presence.shown(["t1", "t2"]);
    await when(() => reports.length === 1);
    presence.shown(["t2", "t1"]);
    expect([presence.due(), reports.length]).toEqual([PRESENCE_HEARTBEAT_MS, 1]);
    now = PRESENCE_HEARTBEAT_MS - 1;
    presence.fire();
    expect(reports.length).toBe(1);
    now = PRESENCE_HEARTBEAT_MS;
    presence.fire();
    await when(() => reports.length === 2);
    // a pane hidden: the new set at once
    presence.shown(["t2"]);
    await when(() => reports.length === 3);
    await presence.leave();
    expect([sets(reports), reports.map(({ seq }) => seq), reports[0]]).toEqual([
      [["t1", "t2"], ["t1", "t2"], ["t2"], []], [1, 2, 3, 4], { core: "c1", screen: "s1", seq: 1, panes: ["t1", "t2"] },
    ]);
    expect(presence.due()).toBeNull();
  });

  it("a quit after the line went still says the screen shows nothing, for the core it last named; with no core ever named it says nothing", async () => {
    const { reports, server, when } = recording();
    let online = true;
    const presence = new Presence({ server, core: async () => { if (!online) throw new Error("offline"); return "c1"; }, now: () => 0, screen: "s1" });
    presence.shown(["t1"]);
    await when(() => reports.length === 1);
    online = false;
    await presence.leave();
    expect(reports.at(-1)).toEqual({ core: "c1", screen: "s1", seq: 2, panes: [] });

    const never = recording();
    const silent = new Presence({ server: never.server, core: async () => { throw new Error("offline"); }, now: () => 0, screen: "s2" });
    silent.shown(["t1"]);
    await silent.leave();
    expect(never.reports).toEqual([]);
  });
});

const runs: Run[] = [];
afterEach(async () => {
  for (const run of runs.splice(0)) await run.close();
});

describe("the screen's presence, from the real loop", () => {
  it("says what the shown tab holds, again at each heartbeat, the next tab's terminals once the first is hidden, and nothing at quit", async () => {
    const reports: PresenceReport[] = [];
    const waiting: { met: () => boolean; go: () => void }[] = [];
    const when = (met: () => boolean) => new Promise<void>((go) => { if (met()) go(); else waiting.push({ met, go }); });
    const server = ovisServer("http://127.0.0.1:9", async (url, init) => {
      if (new URL(url).pathname === "/api/screen/presence" && typeof init.body === "string") {
        reports.push(JSON.parse(init.body) as PresenceReport);
        for (const waiter of [...waiting]) if (waiter.met()) { waiting.splice(waiting.indexOf(waiter), 1); waiter.go(); }
      }
      return Response.json({ ok: true });
    });
    const run = await Run.start({ fixture: demo, server, reportPresence: true });
    runs.push(run);
    await run.live();
    await when(() => reports.length >= 1);
    const shown = sets(reports).at(-1)!;
    expect(shown.length).toBeGreaterThan(0);

    const told = reports.length;
    await run.advance(PRESENCE_HEARTBEAT_MS);
    await when(() => reports.length > told);
    expect(sets(reports).at(-1)).toEqual(shown);

    // the next tab: the first tab's terminals are hidden, the next tab's shown
    run.loop.dispatch({ type: "action", action: "next_tab", at: run.clock.current });
    await run.advance(100);
    await when(() => sets(reports).some((set) => set.length > 0 && set.every((pane) => !shown.includes(pane))));

    await run.keys("ctrl+b,q");
    await run.advance(100);
    expect(await run.loop.done).toEqual({ kind: "quit" });
    expect([sets(reports).at(-1), reports.map(({ seq }) => seq).every((seq, at, all) => at === 0 || seq > all[at - 1]!)]).toEqual([[], true]);
  });
});
