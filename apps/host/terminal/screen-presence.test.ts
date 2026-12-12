import { describe, expect, test } from "bun:test";
import { PRESENCE_HEARTBEAT_MS, PRESENCE_TTL_MS } from "../../../packages/protocol/screen-presence.ts";
import type { LeaseServerFrame } from "../../../packages/protocol/typing-lease.ts";
import { ScreenPresence } from "./screen-presence.ts";
import { LEASE_MARGIN_MS, LEASE_TTL_MS, type LeaseClock, TypingLeases } from "./typing-lease.ts";

/** A clock the test moves: timers run when it passes their time, in order. */
function fakeClock(): LeaseClock & { advance(ms: number): void } {
  let at = 0;
  const due: { at: number; run: () => void; live: boolean }[] = [];
  return {
    now: () => at,
    after: (ms, run) => { const timer = { at: at + ms, run, live: true }; due.push(timer); return () => { timer.live = false; }; },
    advance(ms) {
      const until = at + ms;
      for (;;) {
        const next = due.filter((timer) => timer.live && timer.at <= until).sort((a, b) => a.at - b.at)[0];
        if (next === undefined) break;
        at = next.at;
        next.live = false;
        next.run();
      }
      at = until;
    },
  };
}

function scene() {
  const clock = fakeClock();
  const leases = new TypingLeases(clock);
  const presence = new ScreenPresence(leases, clock);
  const told = new Map<string, LeaseServerFrame[]>();
  const ask = (connection: string, pane = "p"): LeaseServerFrame => {
    leases.request(pane, connection, (frame) => told.set(connection, [...told.get(connection) ?? [], frame]));
    return told.get(connection)!.at(-1)!;
  };
  return { clock, leases, presence, told: (connection: string) => told.get(connection) ?? [], ask };
}

const REFUSED: LeaseServerFrame = { type: "lease-end", pane_id: "p", reason: "refused" };

describe("an Ovis TUI's presence keeps the typing lease shut where it shows a pane", () => {
  test("a TUI attach ends a live lease at once: the holder is told, so the browser erases its guesses", () => {
    const { presence, told, ask } = scene();
    const grant = ask("b");
    if (grant.type !== "lease-grant") throw new Error(`not granted: ${JSON.stringify(grant)}`);
    presence.report({ screen: "s1", seq: 1, panes: ["p"] });
    // the frame a browser ends its epoch on, erasing every guess (apps/web/src/lib/useTerminalMount.lease.test.ts)
    expect(told("b").at(-1)).toEqual({ type: "lease-end", pane_id: "p", seq: grant.seq, reason: "ended" });
  });

  test("no grant and no renewal while any screen shows the pane; another pane is its own", () => {
    const { presence, ask } = scene();
    ask("b");
    presence.report({ screen: "s1", seq: 1, panes: ["p"] });
    presence.report({ screen: "s2", seq: 1, panes: ["p"] });
    expect([ask("b"), ask("c")]).toEqual([REFUSED, REFUSED]);
    presence.report({ screen: "s1", seq: 2, panes: [] });
    expect(ask("c")).toEqual(REFUSED);
    expect(ask("c", "q")).toMatchObject({ type: "lease-grant", pane_id: "q" });
  });

  test("a heartbeat keeps the pane shut; once reports stop (the TUI crashed) it lapses after the TTL and grants come back", () => {
    const { clock, presence, ask } = scene();
    presence.report({ screen: "s1", seq: 1, panes: ["p"] });
    clock.advance(PRESENCE_HEARTBEAT_MS);
    presence.report({ screen: "s1", seq: 2, panes: ["p"] });
    clock.advance(PRESENCE_TTL_MS - 1);
    expect(ask("c")).toEqual(REFUSED);
    clock.advance(1);
    expect(ask("c")).toMatchObject({ type: "lease-grant", pane_id: "p" });
  });

  test("a hide or a quit (the set without the pane) frees it at once; a report older than the screen's last changes nothing", () => {
    const { presence, ask } = scene();
    presence.report({ screen: "s1", seq: 5, panes: ["p"] });
    presence.report({ screen: "s1", seq: 6, panes: [] });
    presence.report({ screen: "s1", seq: 4, panes: ["p"] });
    expect(ask("c")).toMatchObject({ type: "lease-grant", pane_id: "p" });
  });

  test("a successor host grants nothing until a presence TTL has passed since it took the core, and a report it hears meanwhile keeps the pane shut", () => {
    const { clock, leases, presence, ask } = scene();
    leases.fence();
    clock.advance(LEASE_TTL_MS + LEASE_MARGIN_MS);
    expect(ask("c")).toEqual(REFUSED);
    presence.report({ screen: "s1", seq: 9, panes: ["p"] });
    clock.advance(PRESENCE_TTL_MS - LEASE_TTL_MS - LEASE_MARGIN_MS);
    expect([ask("c"), ask("c", "q")]).toEqual([REFUSED, expect.objectContaining({ type: "lease-grant", pane_id: "q" })]);
  });
});
