import { describe, expect, test } from "bun:test";
import { PRESENCE_TTL_MS } from "../../../packages/protocol/screen-presence.ts";
import type { LeaseServerFrame } from "../../../packages/protocol/typing-lease.ts";
import { ScreenPresence } from "../terminal/screen-presence.ts";
import { TypingLeases } from "../terminal/typing-lease.ts";
import { handleScreenRequest, SCREEN_PRESENCE_PATH } from "./screen-routes.ts";

const post = (body: unknown) => new Request(`http://127.0.0.1:7421${SCREEN_PRESENCE_PATH}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

describe("the screen's presence route", () => {
  test("only this PC's own window, for the core this server serves, says which panes a screen shows; the lease there is shut", async () => {
    const leases = new TypingLeases();
    const deps = { presence: new ScreenPresence(leases), core: async () => "c1" };
    const report = { core: "c1", screen: "s1", seq: 1, panes: ["t1"] };
    const statusOf = (response: Response | null) => response?.status;
    const ask = () => {
      const frames: LeaseServerFrame[] = [];
      leases.request("t1", "browser", (frame) => frames.push(frame));
      return frames.at(-1)?.type;
    };

    expect([
      statusOf(await handleScreenRequest(post(report), SCREEN_PRESENCE_PATH, false, deps)),
      statusOf(await handleScreenRequest(post({ ...report, core: "c2" }), SCREEN_PRESENCE_PATH, true, deps)),
      statusOf(await handleScreenRequest(post({ ...report, panes: [""] }), SCREEN_PRESENCE_PATH, true, deps)),
      statusOf(await handleScreenRequest(post({ ...report, seq: "1" }), SCREEN_PRESENCE_PATH, true, deps)),
    ]).toEqual([403, 409, 400, 400]);
    expect(ask()).toBe("lease-grant");
    leases.release("t1", "browser", 1);

    const answered = await handleScreenRequest(post(report), SCREEN_PRESENCE_PATH, true, deps);
    expect([answered?.status, await answered?.json()]).toEqual([200, { ok: true, ttl_ms: PRESENCE_TTL_MS }]);
    expect(ask()).toBe("lease-end");
    expect(await handleScreenRequest(post(report), "/api/pane/input", true, deps)).toBeNull();
  });
});
