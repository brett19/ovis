import { expect, it, spyOn } from "bun:test";
import * as launcher from "../panes/agent-launch.ts";
import { AgentController } from "./agent-controller.ts";
import { SessionManager } from "./session-manager.ts";

for (const result of ["ready", "unavailable", "replaced"] as const) {
  it(`binds the first message to its requesting page and the launched process (${result})`, async () => {
    let runtime = "old";
    const sessions = new SessionManager(() => runtime);
    const agents = new AgentController({});
    const steps: string[] = [];
    const create = spyOn(sessions, "create").mockImplementation(async () => {
      steps.push("create");
      return { workspace_id: "w", pane_id: "p" };
    });
    const launch = spyOn(launcher, "agentLaunch").mockImplementation(async (paneId, agent, launched) => {
      steps.push(`launch ${paneId} ${agent.kind}`);
      if (result === "unavailable") return { agent_started: false, error: { code: "agent_start_failed", message: "no agent" } };
      if (result === "replaced") runtime = "new";
      launched?.(42);
      return { agent_started: true };
    });
    const ask = { at: (pane: string) => { steps.push(`bound ${pane}`); }, end: () => { steps.push("end"); } };
    try {
      const answer = await agents.open(sessions, { workspaceId: "w" }, { kind: "omo" }, {
        text: "message", requester: "page",
        ask: requester => { steps.push(`ask ${requester}`); return ask; },
        queue: async (pane, text, kind, request, pid) => {
          steps.push(`queue ${pane} ${kind} ${pid} ${text}`);
          expect(request).toBe(ask);
          return { id: "id", state: "held", error: { code: "unattended", message: "page left" }, created_at: "", request_id: 1, text };
        },
      });
      expect(steps).toEqual(["ask page", "create", "bound p", "launch p omo", ...(result === "ready" ? ["queue p omo 42 message"] : []), "end"]);
      expect(answer).toMatchObject({ workspace_id: "w", pane_id: "p", agent_started: result !== "unavailable" });
      if (result === "ready") expect(answer.first_message).toEqual({ id: "id", held: "unattended" });
      if (result === "unavailable") expect(answer.first_message).toBeNull();
      if (result === "replaced") expect(answer.first_message).toMatchObject({ error: { code: "connect_failed" } });
    } finally {
      create.mockRestore();
      launch.mockRestore();
    }
  });
}
