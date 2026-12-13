import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { act, createElement } from "react";
import type { Machine } from "../../../../packages/protocol/machines.ts";
import type { HerdrPane, SessionSnapshot } from "../../../../packages/protocol/protocol.ts";
import { openPage, type Page } from "../lib/page.fixture.ts";
import { SettingsProvider } from "../lib/settings.ts";
import type { SidebarActivity } from "../lib/sidebarActivity.tsx";
import { SidebarRail } from "./SidebarRail.tsx";

const stylesCss = readFileSync(new URL("../styles.css", import.meta.url), "utf8");
const appTsx = readFileSync(new URL("../App.tsx", import.meta.url), "utf8");

const makePane = (id: string, workspaceId: string, label: string, agent?: string, status: HerdrPane["agent_status"] = "idle"): HerdrPane =>
  ({ pane_id: id, workspace_id: workspaceId, tab_id: `${workspaceId}:t1`, terminal_id: `${id}:term`, revision: 1, focused: id === "p1", agent, agent_status: status, label }) as HerdrPane;

const snapshot: SessionSnapshot = {
  protocol: 22, version: "test", agents: [],
  workspaces: [
    { workspace_id: "w1", label: "checkout-api", active_tab_id: "w1:t1", number: 1, tab_count: 1, pane_count: 2, focused: true, agent_status: "working", worktree: null },
    { workspace_id: "w2", label: "cli-tools", active_tab_id: "w2:t1", number: 2, tab_count: 1, pane_count: 1, focused: false, agent_status: "idle", worktree: null },
  ],
  tabs: [
    { tab_id: "w1:t1", workspace_id: "w1", label: "", number: 1, pane_count: 2, focused: true, agent_status: "working" },
    { tab_id: "w2:t1", workspace_id: "w2", label: "", number: 1, pane_count: 1, focused: false, agent_status: "idle" },
  ],
  panes: [
    makePane("p1", "w1", "Idempotent payments", "claude", "working"),
    makePane("p2", "w1", "export-guard", "codex", "blocked"),
    makePane("p3", "w2", "shell"),
  ],
  layouts: [],
};

const machines: Machine[] = [{ id: "local", name: "workstation", kind: "local", state: "connected", snapshot } as Machine];
const activity: SidebarActivity = {
  status: (_machineId: string, pane: HerdrPane) => pane.agent_status ?? "idle",
  unread: () => false,
  markRead: () => {},
  count: () => 0,
} as unknown as SidebarActivity;

describe("collapsible sidebar icon rail", () => {
  const descriptors = new Map<string, PropertyDescriptor | undefined>();
  let page: Page;

  beforeEach(() => {
    page = openPage();
    for (const [key, value] of Object.entries({ localStorage: page.window.localStorage, HTMLElement: page.window.HTMLElement })) {
      descriptors.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
      Object.defineProperty(globalThis, key, { configurable: true, value });
    }
  });

  afterEach(async () => {
    await page.close();
    for (const [key, descriptor] of descriptors) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
    descriptors.clear();
  });

  it("defines the 44px --sidebar-rail-w token and renders SidebarRail when collapsed on desktop", () => {
    expect(stylesCss).toContain("--sidebar-rail-w: 44px;");
    expect(appTsx).toContain("<SidebarRail");
  });

  it("lists agents and shell workspaces with status dots and triggers expand, select, new, palette and settings", async () => {
    const events: string[] = [];
    await page.render(createElement(SettingsProvider, null, createElement(SidebarRail, {
      machines,
      selectedMachineId: "local",
      selectedPaneId: "p1",
      activity,
      newDisabled: false,
      onExpand: () => events.push("expand"),
      onNew: () => events.push("new"),
      onSelect: (m, p) => events.push(`select:${m}:${p}`),
      onPalette: () => events.push("palette"),
      onSettings: () => events.push("settings"),
    })));

    const nav = page.container.querySelector("nav.sidebar-rail")!;
    expect(nav).not.toBeNull();
    const listButtons = [...nav.querySelectorAll<HTMLButtonElement>(".sidebar-rail-list .sidebar-rail-item")];
    expect(listButtons.map((b) => b.getAttribute("aria-label"))).toEqual([
      "Idempotent payments · checkout-api",
      "export-guard · checkout-api",
      "cli-tools",
    ]);
    expect(listButtons[0]!.getAttribute("aria-current")).toBe("true");
    expect(listButtons[0]!.querySelector('.sidebar-rail-dot[data-status="working"]')).not.toBeNull();
    expect(listButtons[1]!.querySelector('.sidebar-rail-dot[data-status="blocked"]')).not.toBeNull();
    expect(listButtons[2]!.querySelector(".sidebar-rail-dot")).toBeNull();

    await act(async () => {
      nav.querySelector<HTMLButtonElement>('button[aria-label="Show workspace list"]')!.click();
      nav.querySelector<HTMLButtonElement>('button[aria-label="New workspace"]')!.click();
      listButtons[1]!.click();
      listButtons[2]!.click();
      nav.querySelector<HTMLButtonElement>('button[aria-label="Command palette"]')!.click();
      nav.querySelector<HTMLButtonElement>('button[aria-label="Settings"]')!.click();
    });
    expect(events).toEqual(["expand", "new", "select:local:p2", "select:local:p3", "palette", "settings"]);
  });
});
