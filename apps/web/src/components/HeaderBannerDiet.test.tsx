import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { act, createElement } from "react";
import type { HerdrPane, SessionSnapshot } from "../../../../packages/protocol/protocol.ts";
import { AppLayoutContext, appLayoutOf } from "../lib/machineContext.tsx";
import { openPage, type Page } from "../lib/page.fixture.ts";
import { SettingsProvider } from "../lib/settings.ts";
import { BACK_QUERY } from "../lib/sheetHistory.ts";
import { NoticeSlot } from "./NoticeSlot.tsx";
import { PaneCanvas } from "./PaneCanvas.tsx";

const stylesCss = readFileSync(new URL("../styles.css", import.meta.url), "utf8");
const paneCanvasCss = readFileSync(new URL("./PaneCanvas.css", import.meta.url), "utf8");
const appTsx = readFileSync(new URL("../App.tsx", import.meta.url), "utf8");

const TUI = appLayoutOf({ version: "0.9.5", protocol: 22 });

const makePane = (id: string, label?: string): HerdrPane =>
  ({ pane_id: id, workspace_id: "w1", tab_id: "t1", terminal_id: `${id}:term`, revision: 1, focused: id === "p1", agent_status: "idle", label }) as HerdrPane;

const singleSnapshot: SessionSnapshot = {
  protocol: 22, version: "test", agents: [],
  workspaces: [{ workspace_id: "w1", label: "w1", active_tab_id: "t1", number: 1, tab_count: 1, pane_count: 1, focused: true, agent_status: "idle", worktree: null }],
  tabs: [{ tab_id: "t1", workspace_id: "w1", label: "", number: 1, pane_count: 1, focused: true, agent_status: "idle" }],
  panes: [makePane("p1", "solo")],
  layouts: [{
    tab_id: "t1", workspace_id: "w1", focused_pane_id: "p1", zoomed: false, area: { x: 0, y: 0, width: 100, height: 40 },
    panes: [{ pane_id: "p1", focused: true, rect: { x: 0, y: 0, width: 100, height: 40 } }],
    splits: [],
  }],
};

const splitSnapshot: SessionSnapshot = {
  protocol: 22, version: "test", agents: [],
  workspaces: [{ workspace_id: "w1", label: "w1", active_tab_id: "t1", number: 1, tab_count: 1, pane_count: 2, focused: true, agent_status: "idle", worktree: null }],
  tabs: [{ tab_id: "t1", workspace_id: "w1", label: "", number: 1, pane_count: 2, focused: true, agent_status: "idle" }],
  panes: [makePane("p1", "left"), makePane("p2", "right")],
  layouts: [{
    tab_id: "t1", workspace_id: "w1", focused_pane_id: "p1", zoomed: false, area: { x: 0, y: 0, width: 100, height: 40 },
    panes: [
      { pane_id: "p1", focused: true, rect: { x: 0, y: 0, width: 50, height: 40 } },
      { pane_id: "p2", focused: false, rect: { x: 50, y: 0, width: 50, height: 40 } },
    ],
    splits: [{ id: "split_0_root", direction: "right", ratio: 0.5, rect: { x: 0, y: 0, width: 100, height: 40 } }],
  }],
};

describe("header and banner diet", () => {
  const descriptors = new Map<string, PropertyDescriptor | undefined>();
  let page: Page;

  beforeEach(() => {
    page = openPage();
    Object.defineProperty(page.window, "matchMedia", { configurable: true, value: (query: string) => ({
      matches: query === BACK_QUERY ? false : false, addEventListener() {}, removeEventListener() {},
    }) });
    Object.defineProperty(page.window, "requestAnimationFrame", { configurable: true, value: () => 1 });
    Object.defineProperty(page.window, "cancelAnimationFrame", { configurable: true, value: () => {} });
    Object.defineProperty(page.window.navigator, "platform", { configurable: true, value: "Linux" });
    Object.defineProperty(page.window.document, "visibilityState", { configurable: true, value: "visible" });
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

  it("renders no header on a single pane even when headInMore is false", async () => {
    await page.render(createElement(SettingsProvider, null, createElement(AppLayoutContext.Provider, { value: TUI },
      createElement(PaneCanvas, { snapshot: singleSnapshot, pane: singleSnapshot.panes[0]!, selectedPaneId: "p1", headInMore: false, onSelect: () => {}, onChanged: () => {}, renderPane: () => null }))));
    expect(page.container.querySelectorAll(".pane-frame-head")).toHaveLength(0);
  });

  it("uses one 28px header row on split panes", async () => {
    expect(stylesCss).toContain("--pane-bar-h: 28px;");
    expect(paneCanvasCss).toMatch(/\.pane-frame-head\s*\{[^}]*height:\s*var\(--pane-bar-h\)/);

    await page.render(createElement(SettingsProvider, null, createElement(AppLayoutContext.Provider, { value: TUI },
      createElement(PaneCanvas, { snapshot: splitSnapshot, pane: splitSnapshot.panes[0]!, selectedPaneId: "p1", onSelect: () => {}, onChanged: () => {}, renderPane: () => null }))));
    expect(page.container.querySelectorAll(".pane-frame-head")).toHaveLength(2);
  });

  it("consolidates pane-column notices into a single NoticeSlot instead of stacking banners above panes", () => {
    expect(appTsx).toContain("<NoticeSlot>");
    expect(appTsx).toContain("</NoticeSlot>");
  });

  it("folds multiple active notices into one toast/status slot and lets the user cycle or expand all", async () => {
    // 0 active notices -> collapsed to data-count="0"
    await page.render(createElement(SettingsProvider, null, createElement(NoticeSlot, null, null, false)));
    expect(page.container.querySelector(".notice-slot")?.getAttribute("data-count")).toBe("0");
    expect(page.container.querySelector(".notice-slot-controls")).toBeNull();

    // 1 active notice -> visible, no pager needed
    await page.render(createElement(SettingsProvider, null, createElement(NoticeSlot, null,
      createElement("div", { className: "n1" }, "Only notice"),
    )));
    expect(page.container.querySelector(".notice-slot")?.getAttribute("data-count")).toBe("1");
    expect(page.container.querySelector(".n1")?.hasAttribute("data-notice-folded")).toBe(false);
    expect(page.container.querySelector(".notice-slot-controls")).toBeNull();

    // 3 active notices -> only 1 shown at a time; Next cycles; Show all expands all 3
    await page.render(createElement(SettingsProvider, null, createElement(NoticeSlot, null,
      createElement("div", { className: "n1" }, "First notice"),
      createElement("div", { className: "n2" }, "Second notice"),
      createElement("div", { className: "n3" }, "Third notice"),
    )));
    expect(page.container.querySelector(".notice-slot")?.getAttribute("data-count")).toBe("3");
    expect(page.container.querySelector(".notice-slot-counter")?.textContent).toBe("1 / 3");
    expect(page.container.querySelector(".n1")?.hasAttribute("data-notice-folded")).toBe(false);
    expect(page.container.querySelector(".n2")?.hasAttribute("data-notice-folded")).toBe(true);
    expect(page.container.querySelector(".n3")?.hasAttribute("data-notice-folded")).toBe(true);

    await act(async () => {
      page.container.querySelector<HTMLButtonElement>('button[aria-label="Next notice"]')!.click();
    });
    expect(page.container.querySelector(".notice-slot-counter")?.textContent).toBe("2 / 3");
    expect(page.container.querySelector(".n1")?.hasAttribute("data-notice-folded")).toBe(true);
    expect(page.container.querySelector(".n2")?.hasAttribute("data-notice-folded")).toBe(false);

    await act(async () => {
      page.container.querySelector<HTMLButtonElement>(".notice-slot-toggle")!.click();
    });
    expect(page.container.querySelector(".notice-slot")?.getAttribute("data-expanded")).toBe("true");
    expect(page.container.querySelector(".n1")?.hasAttribute("data-notice-folded")).toBe(false);
    expect(page.container.querySelector(".n2")?.hasAttribute("data-notice-folded")).toBe(false);
    expect(page.container.querySelector(".n3")?.hasAttribute("data-notice-folded")).toBe(false);
  });
});
