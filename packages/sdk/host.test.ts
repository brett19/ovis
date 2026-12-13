import { describe, expect, it } from "bun:test";
import { createOvisClient, createSurface, type OvisTransport } from "./index.ts";
import { createHostClient } from "./host.ts";

function fixture(...answers: Response[]) {
  const calls: { path: string; body: unknown; method: string }[] = [];
  const transport: OvisTransport = {
    openSocket(path) { throw new Error(`Unexpected socket ${path}`); },
    async fetch(path, init) {
      calls.push({ path, body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined, method: init?.method ?? "GET" });
      const response = answers.shift();
      if (!response) throw new Error(`Unexpected request ${path}`);
      return response;
    },
  };
  return { calls, transport, client: createOvisClient({ transport }) };
}

describe("one host over an injected transport", () => {
  it("expands a compact roster and retries an unreadable one with the full fields", async () => {
    const compact = { id: "pc", snapshot: { panes: [], agent_refs: [] } };
    const broken = { id: "pc", snapshot: { panes: [], agent_refs: [{ pane_id: "unknown" }] } };
    const full = { id: "pc", snapshot: { panes: [], agents: [] } };
    const { client, calls } = fixture(Response.json({ machines: [compact] }), Response.json({ machines: [broken] }), Response.json({ machines: [full] }));
    expect(await client.machines.list({ compact: true })).toMatchObject({ machines: [full] });
    expect(await client.host.machines.fetchMachines()).toMatchObject([full]);
    const urls = calls.map(call => new URL(call.path, "http://localhost"));
    expect(urls.map(url => url.searchParams.get("compact_agents"))).toEqual(["1", "1", null]);
    expect(urls[1]!.searchParams.get("actions")).toBeTruthy();
    expect(urls[2]!.searchParams.get("actions")).toEqual(urls[1]!.searchParams.get("actions"));
  });

  it("keeps host clients, translations and machine IDs separate", async () => {
    const first = fixture(Response.json({ error: { code: "read_only" } }, { status: 403 }));
    const second = fixture(Response.json({ commands: [] }));
    const one = createHostClient({ ...first.transport, describeError: code => code === "read_only" ? "Watching" : undefined });
    await expect(one.panes.closePane("p", "a")).rejects.toMatchObject({ status: 403, detail: "Watching" });
    await second.client.host.panes.fetchPaneCommands("p", "b");
    expect(first.calls).toEqual([{ path: "/api/machines/a/pane/close", body: { pane_id: "p" }, method: "POST" }]);
    expect(second.calls[0]!.path).toBe("/api/machines/b/pane/commands?pane_id=p");
  });

  it("uses the displayed prompt id and the selected PC through the SDK and the tool registry", async () => {
    const shown = { prompt: { id: "card" } };
    const { client, calls } = fixture(Response.json(shown), Response.json(shown), Response.json({ ok: true }),
      Response.json({ error: { code: "prompt_changed" } }, { status: 409 }));
    const surface = createSurface(client, { only: ["sessions.*"] });
    const input = { paneId: "w1:p2", machineId: "remote" };
    const answer = { prompt_id: "card", option_index: 0 };
    expect(await client.host.panes.fetchPanePromptState(input.paneId, input.machineId)).toMatchObject(shown);
    expect(await surface.call("sessions.prompt", input)).toEqual(shown);
    expect(await surface.call("sessions.answer", { ...input, answer })).toEqual({ ok: true });
    await expect(client.machine("remote").sessions.get(input.paneId).answer(answer)).rejects.toMatchObject({ kind: "conflict", code: "prompt_changed" });
    expect(calls[0]).toEqual(calls[1]!);
    expect(calls.slice(2)).toEqual(Array(2).fill({
      path: "/api/machines/remote/pane/prompt/answer", method: "POST", body: { pane_id: "w1:p2", ...answer },
    }));
    await expect(surface.call("sessions.answer", { ...input, answer: { ...answer, pane_id: "other" } })).rejects.toMatchObject({ code: "invalid_arguments" });
    expect(calls).toHaveLength(4);
  });

  it.each([
    [400, "invalid_answer", "usage"],
    [409, "prompt_changed", "conflict"],
    [504, "reply_unconfirmed", "outcome_unknown"],
  ] as const)("preserves a known prompt refusal from HTTP %i", async (status, code, kind) => {
    const { client, calls } = fixture(Response.json({ error: { code } }, { status }));
    await expect(client.sessions.get("p").answer({ prompt_id: "card", option_index: 1 })).rejects.toMatchObject({ code, kind });
    expect(calls).toHaveLength(1);
  });

  it("keeps discovery and invocation on the same policy and never sends a refused call", async () => {
    const { client, calls } = fixture();
    const only = ["sessions.*"];
    const watch = createSurface(client, { only, exclude: ["sessions.read"], readOnly: true });
    only[0] = "*";
    expect(watch.entries.map(entry => entry.name)).toEqual(["sessions.list"]);
    await expect(watch.call("sessions.prompt")).rejects.toMatchObject({ code: "read_only" });
    await expect(watch.call("sessions.answer")).rejects.toMatchObject({ code: "read_only" });
    await expect(watch.call("sessions.read")).rejects.toMatchObject({ code: "tool_filtered" });
    await expect(watch.call("machines.list")).rejects.toMatchObject({ code: "tool_filtered" });
    expect(calls).toHaveLength(0);
  });
});
