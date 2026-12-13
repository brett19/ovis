import { expect, it } from "bun:test";
import type { HerdrPane } from "../../../packages/protocol/protocol.ts";
import { SUPPORTED_AGENT_KINDS } from "../../../packages/protocol/supported-agents.ts";
import { storeAgentVersion } from "../agents/common/agent-version.ts";
import { commandDataRoute } from "./command-data-send.ts";
import { prepareCommandSend } from "./command-sends.ts";
import { builtinCommands, scanPaneCommands } from "./commands.ts";

const pane: HerdrPane = {
  pane_id: "driver", terminal_id: "term", tab_id: "tab", workspace_id: "workspace", agent_status: "idle", focused: true, revision: 1,
};

function route(agent: string, text: string) {
  const sent = prepareCommandSend({ ...pane, agent }, text);
  if (!sent) throw new Error(`No command recorded for ${agent} ${text}`);
  return commandDataRoute(sent, text);
}

it("routes commands from the pane's catalog with the provider's argument syntax", () => {
  expect(route("codex", "/plan  ")).toEqual({ agent: "codex", kind: "plan" });
  expect(route("codex", "/plan work")).toBeNull();
  expect(route("codex", "/compact")).toBeNull();
  expect(route("opencode", "/compact")).toEqual({ agent: "opencode", kind: "compact" });
  expect(route("opencode", "/compact focus")).toBeNull();
  expect(route("opencode", "/review  staged\nfiles")).toEqual({ agent: "opencode", kind: "command", name: "review", text: " staged\nfiles" });
  expect(route("opencode", "/review @skill")).toBeNull();
  expect(route("opencode", "/models")).toBeNull();
  expect(route("gentle-shell", "/efforts high")).toEqual({ agent: "omo", kind: "effort", level: "high" });
  expect(route("gentle-shell", "/plan")).toBeNull();
});

it("keeps ordinary commands typed on other agents and skips discovery where no source exists", async () => {
  for (const agent of SUPPORTED_AGENT_KINDS) {
    if (agent !== "opencode" && agent !== "codex") expect(route(agent, "/plan"), agent).toBeNull();
    if (agent !== "opencode" && agent !== "pi" && agent !== "omo") expect(route(agent, "/efforts high"), agent).toBeNull();
  }
  for (const agent of ["custom", "constructor", "__proto__", "toString", "dsh-tui", null, undefined]) {
    expect(builtinCommands(agent)).toEqual([]);
    expect(await scanPaneCommands(agent, null, {}, null, AbortSignal.abort())).toEqual([]);
    if (agent) expect(route(agent, "/review")).toBeNull();
  }
});

it("reads the version from the store the agent uses and keeps unknown or unreadable stores unverified", () => {
  const bytes = Buffer.from('{"type":"session_meta","payload":{"cli_version":"1.2.3"}}\n{"version":"4.5.6"}\n');
  const reader = { size: () => bytes.length, read: () => bytes };
  const source = { path: "store", sessionId: "session", readVersion: () => "7.8.9" };
  expect(storeAgentVersion("codex", source, reader)).toBe("1.2.3");
  expect(storeAgentVersion("claude", source, reader)).toBe("4.5.6");
  expect(storeAgentVersion("opencode", source, reader)).toBe("7.8.9");
  expect(storeAgentVersion("custom", source, reader)).toBeNull();
  expect(storeAgentVersion("opencode", { ...source, readVersion: () => { throw new Error("offline"); } }, reader)).toBeNull();
});
