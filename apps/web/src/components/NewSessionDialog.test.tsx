import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from "bun:test";
import { act } from "react";

import { openPage, type Page } from "../lib/page.fixture.ts";
import { SettingsProvider } from "../lib/settings.ts";
import { MachineContext } from "../lib/machineContext.tsx";
import { BACK_QUERY } from "../lib/sheetHistory.ts";
import { clearNewSessionDrafts, NewSessionDialog } from "./NewSessionDialog.tsx";

describe("NewSessionDialog", () => {
  let page: Page;
  // what the stubbed PC answers: the agents it offers and the Claude sign-ins it lists, and the last create request it got
  let agentsAnswer: unknown[] = [{ kind: "codex", label: "Codex" }];
  let accountsAnswer: unknown = {};
  let accountsReply: (() => Promise<Response>) | null = null;
  let requests: { path: string; body: { agent?: { kind: string; args?: string[]; account?: string } } }[] = [];
  const HTMLElementBefore = Object.getOwnPropertyDescriptor(globalThis, "HTMLElement");
  const ResizeObserverBefore = Object.getOwnPropertyDescriptor(globalThis, "ResizeObserver");

  beforeEach(() => {
    page = openPage("http://ovis.test/");
    Object.defineProperty(globalThis, "HTMLElement", { configurable: true, value: page.window.HTMLElement });
    Object.defineProperty(globalThis, "ResizeObserver", {
      configurable: true,
      value: class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    });
    Object.defineProperty(page.window, "matchMedia", {
      configurable: true,
      writable: true,
      value: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    });
    clearNewSessionDrafts();
    agentsAnswer = [{ kind: "codex", label: "Codex" }];
    accountsAnswer = {};
    accountsReply = null;
    requests = [];
    spyOn(globalThis, "fetch").mockImplementation(
      Object.assign(
        async (input: string | URL | Request, init?: RequestInit) => {
          const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          if (url.includes("/agents/catalog")) return Response.json({ agents: [] });
          if (url.includes("/agent-accounts")) return accountsReply ? accountsReply() : Response.json(accountsAnswer);
          if (url.includes("/agents")) return Response.json({ agents: agentsAnswer });
          if (url.includes("/workspace/create") || url.includes("/tab/create")) {
            requests.push({ path: url, body: JSON.parse(typeof init?.body === "string" ? init.body : "{}") });
            return Response.json({ workspace_id: "w2", pane_id: "p2", agent_started: true });
          }
          if (url.includes("/workspace/create")) return Response.json({ workspace_id: "w2", pane_id: "p2", agent_started: true });
          if (url.includes("/directories")) return Response.json({ path: "/work", home: "/home/dev", entries: [] });
          return Response.json({});
        },
        { preconnect: globalThis.fetch.preconnect },
      ),
    );
  });

  afterEach(async () => {
    clearNewSessionDrafts();
    await page.close();
    mock.restore();
    if (HTMLElementBefore) Object.defineProperty(globalThis, "HTMLElement", HTMLElementBefore);
    else Reflect.deleteProperty(globalThis, "HTMLElement");
    if (ResizeObserverBefore) Object.defineProperty(globalThis, "ResizeObserver", ResizeObserverBefore);
    else Reflect.deleteProperty(globalThis, "ResizeObserver");
  });

  const dispatchEscape = async (target: EventTarget = document.activeElement ?? document.body): Promise<void> => {
    await act(async () => {
      target.dispatchEvent(new page.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }) as unknown as Event);
    });
  };

  it("renders UiDialog form markers, submits workspace creation, and closes only AgentPicker on Escape when picker is open", async () => {
    let closed = 0;
    const created: Array<[string, boolean]> = [];
    await page.render(
      <SettingsProvider>
        <MachineContext.Provider value="local">
          <NewSessionDialog
            open
            machineName="devbox"
            defaultCwd="/work/repo"
            onClose={() => { closed += 1; }}
            onCreated={(paneId, started) => { created.push([paneId, started]); }}
          />
        </MachineContext.Provider>
      </SettingsProvider>,
    );
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });

    const scrim = document.querySelector<HTMLElement>(".modal-scrim.new-session-scrim");
    const form = document.querySelector<HTMLFormElement>("form.modal.new-session-modal");
    expect(scrim).not.toBeNull();
    expect(form).not.toBeNull();
    expect(form?.getAttribute("role")).toBe("dialog");
    expect(form?.getAttribute("aria-modal")).toBe("true");
    expect(document.querySelector("#new-session-title")?.textContent).toBe("New workspace · devbox");

    // Opening AgentPicker and pressing Escape closes only the picker, not the dialog
    const trigger = document.querySelector<HTMLButtonElement>(".agent-picker-trigger")!;
    Object.defineProperty(trigger.parentElement!, "getBoundingClientRect", {
      value: () => new page.window.DOMRect(0, 100, 300, 40),
    });
    await act(async () => { trigger.click(); });
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    await dispatchEscape(trigger);
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(closed).toBe(0);

    // Submitting the form calls createWorkspace and delivers onCreated
    await act(async () => {
      form!.dispatchEvent(new page.window.Event("submit", { bubbles: true, cancelable: true }) as unknown as Event);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(created).toEqual([["p2", false]]);

    // Pressing Escape when picker is closed closes the dialog
    await dispatchEscape(trigger);
    expect(closed).toBe(1);
  });

  it("keeps 3-level nested phone Back handling without double-registering via UiDialog", async () => {
    Object.defineProperty(page.window, "matchMedia", {
      configurable: true,
      writable: true,
      value: (query: string) => ({
        matches: query === BACK_QUERY,
        addEventListener() {},
        removeEventListener() {},
      }),
    });
    const pushed: unknown[] = [];
    const origPush = window.history.pushState.bind(window.history);
    window.history.pushState = ((state: unknown, ...rest: [string, (string | URL | null)?]) => {
      pushed.push(state);
      return origPush(state, ...rest);
    }) as History["pushState"];

    try {
      await page.render(
        <SettingsProvider>
          <MachineContext.Provider value="local">
            <NewSessionDialog open defaultCwd="/work" onClose={() => undefined} onCreated={() => undefined} />
          </MachineContext.Provider>
        </SettingsProvider>,
      );
      // Only NewSessionDialog's own top-level usePhoneSheetBack pushes (manageBack={false} on UiDialog)
      expect(pushed).toHaveLength(1);
    } finally {
      window.history.pushState = origPush;
    }
  });
  describe("account and model memory", () => {
    const two = { claude: [{ key: "claude:uuid-a", label: "a@example.test" }, { key: "claude:uuid-b", label: "b@example.test" }] };
    const claude = [{ kind: "claude", label: "Claude Code" }];

    const open = async (): Promise<void> => {
      await page.render(
        <SettingsProvider>
          <MachineContext.Provider value="pc1">
            <NewSessionDialog open defaultCwd="/work/repo" onClose={() => undefined} onCreated={() => undefined} />
          </MachineContext.Provider>
        </SettingsProvider>,
      );
      await act(async () => { for (let turn = 0; turn < 6; turn += 1) await Promise.resolve(); });
    };
    const choose = async (selector: string, value: string): Promise<void> => {
      const field = document.querySelector<HTMLSelectElement>(selector)!;
      await act(async () => {
        Object.getOwnPropertyDescriptor(page.window.HTMLSelectElement.prototype, "value")!.set!.call(field, value);
        field.dispatchEvent(new page.window.Event("change", { bubbles: true }) as unknown as Event);
      });
    };
    const typeModel = async (value: string): Promise<void> => {
      const field = document.querySelector<HTMLInputElement>("#new-session-model")!;
      await act(async () => {
        Object.getOwnPropertyDescriptor(page.window.HTMLInputElement.prototype, "value")!.set!.call(field, value);
        field.dispatchEvent(new page.window.Event("input", { bubbles: true }) as unknown as Event);
      });
    };
    const start = async (): Promise<void> => {
      const form = document.querySelector<HTMLFormElement>("form.modal.new-session-modal")!;
      await act(async () => {
        form.dispatchEvent(new page.window.Event("submit", { bubbles: true, cancelable: true }) as unknown as Event);
        for (let turn = 0; turn < 6; turn += 1) await Promise.resolve();
      });
    };

    it("shows the account choice for Claude with two sign-ins, and sends the chosen key in the create request", async () => {
      window.localStorage.setItem("ovis:new-session-agent", "claude");
      agentsAnswer = claude;
      accountsAnswer = two;
      await open();
      const picker = document.querySelector<HTMLSelectElement>("#new-session-account");
      expect(picker).not.toBeNull();
      expect([...picker!.options].map((option) => [option.value, option.textContent])).toEqual([["", "Default"], ["claude:uuid-a", "a@example.test"], ["claude:uuid-b", "b@example.test"]]);
      await choose("#new-session-account", "claude:uuid-b");
      await start();
      expect(requests).toHaveLength(1);
      expect(requests[0]!.body.agent).toEqual({ kind: "claude", account: "claude:uuid-b" });
    });

    it("sends no account while Default stays chosen", async () => {
      window.localStorage.setItem("ovis:new-session-agent", "claude");
      agentsAnswer = claude;
      accountsAnswer = two;
      await open();
      await start();
      expect(requests[0]!.body.agent).toEqual({ kind: "claude" });
    });

    it("hides the choice with one sign-in, with none, and for another agent", async () => {
      window.localStorage.setItem("ovis:new-session-agent", "claude");
      agentsAnswer = claude;
      accountsAnswer = { claude: [two.claude[0]] };
      await open();
      expect(document.querySelector("#new-session-account")).toBeNull();
      await page.close();
      page = openPage("http://ovis.test/");
      window.localStorage.setItem("ovis:new-session-agent", "codex");
      agentsAnswer = [...claude, { kind: "codex", label: "Codex" }];
      accountsAnswer = two;
      await open();
      expect(document.querySelector("#new-session-account")).toBeNull();
    });

    const remembering = (): void => {
      window.localStorage.setItem("ovis:new-session-agent", "claude");
      window.localStorage.setItem("ovis:new-session-account:pc1", "claude:uuid-b");
      agentsAnswer = claude;
    };
    const submitButton = (): HTMLButtonElement => document.querySelector<HTMLButtonElement>("button.new-session-submit")!;

    it("holds a launch until the list arrives when an account is remembered, then starts under it", async () => {
      remembering();
      const list = Promise.withResolvers<Response>();
      accountsReply = () => list.promise;
      await open();
      expect(submitButton().disabled).toBeTrue();
      await start();
      expect(requests).toHaveLength(0);
      await act(async () => {
        list.resolve(Response.json(two));
        for (let turn = 0; turn < 10; turn += 1) await Promise.resolve();
      });
      await start();
      expect(requests[0]!.body.agent).toEqual({ kind: "claude", account: "claude:uuid-b" });
    });

    it("starts under the default when the list cannot be read", async () => {
      remembering();
      accountsReply = async () => Response.json({ error: { code: "internal", message: "no" } }, { status: 500 });
      await open();
      await start();
      expect(requests[0]!.body.agent).toEqual({ kind: "claude" });
    });

    it("stops waiting for a list that never arrives", async () => {
      remembering();
      accountsReply = () => new Promise<Response>(() => undefined);
      const real = page.window.setTimeout.bind(page.window);
      let giveUp: (() => void) | undefined;
      spyOn(window, "setTimeout").mockImplementation(((run: () => void, ms?: number) => {
        if (ms !== 5_000) return real(run, ms);
        giveUp = run;
        return 0;
      }) as unknown as typeof window.setTimeout);
      await open();
      expect(submitButton().disabled).toBeTrue();
      await act(async () => giveUp!());
      await start();
      expect(requests[0]!.body.agent).toEqual({ kind: "claude" });
    });

    it("restores no account while the picker is hidden", async () => {
      remembering();
      accountsAnswer = { claude: [two.claude[1]] };
      await open();
      await start();
      expect(requests[0]!.body.agent).toEqual({ kind: "claude" });
    });

    it("remembers the account for this PC, preselects it next time, and falls back to Default when it is gone", async () => {
      window.localStorage.setItem("ovis:new-session-agent", "claude");
      agentsAnswer = claude;
      accountsAnswer = two;
      await open();
      await choose("#new-session-account", "claude:uuid-a");
      await start();
      expect(window.localStorage.getItem("ovis:new-session-account:pc1")).toBe("claude:uuid-a");
      expect(window.localStorage.getItem("ovis:new-session-account:pc2")).toBeNull();
      await page.close();
      page = openPage("http://ovis.test/");
      window.localStorage.setItem("ovis:new-session-agent", "claude");
      window.localStorage.setItem("ovis:new-session-account:pc1", "claude:uuid-a");
      await open();
      expect(document.querySelector<HTMLSelectElement>("#new-session-account")!.value).toBe("claude:uuid-a");
      await page.close();
      page = openPage("http://ovis.test/");
      window.localStorage.setItem("ovis:new-session-agent", "claude");
      window.localStorage.setItem("ovis:new-session-account:pc1", "claude:gone");
      await open();
      expect(document.querySelector<HTMLSelectElement>("#new-session-account")!.value).toBe("");
    });

    it("remembers the model and effort changed here for the agent, and starts with them next time", async () => {
      window.localStorage.setItem("ovis:new-session-agent", "claude");
      agentsAnswer = claude;
      await open();
      await typeModel("fable");
      await choose("#new-session-effort", "high");
      await start();
      expect(requests[0]!.body.agent).toEqual({ kind: "claude", args: ["--model", "fable", "--effort", "high"] });
      expect(JSON.parse(window.localStorage.getItem("ovis:new-session-launch:claude")!)).toEqual({ model: "fable", effort: "high", base: { model: "", effort: "" } });
      await page.close();
      page = openPage("http://ovis.test/");
      window.localStorage.setItem("ovis:new-session-agent", "claude");
      window.localStorage.setItem("ovis:new-session-launch:claude", JSON.stringify({ model: "fable", effort: "high", base: { model: "", effort: "" } }));
      await open();
      expect(document.querySelector<HTMLInputElement>("#new-session-model")!.value).toBe("fable");
      expect(document.querySelector<HTMLSelectElement>("#new-session-effort")!.value).toBe("high");
    });

    it("drops a remembered model and effort once Settings' default for the agent is not the one they were taken over", async () => {
      window.localStorage.setItem("ovis:new-session-agent", "claude");
      window.localStorage.setItem("ovis:new-session-launch:claude", JSON.stringify({ model: "fable", effort: "high", base: { model: "opus", effort: "low" } }));
      agentsAnswer = claude;
      await open();
      expect(document.querySelector<HTMLInputElement>("#new-session-model")!.value).toBe("");
      expect(document.querySelector<HTMLSelectElement>("#new-session-effort")!.value).toBe("");
    });

    it("keeps nothing when the model and effort were not changed", async () => {
      window.localStorage.setItem("ovis:new-session-agent", "claude");
      agentsAnswer = claude;
      await open();
      await start();
      expect(window.localStorage.getItem("ovis:new-session-launch:claude")).toBeNull();
    });
  });
});
