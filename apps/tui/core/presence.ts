/**
 * Where this screen is, told to the PC's Ovis server (packages/protocol/screen-presence.ts): the terminals it shows now.
 * The screen types into its own hc channel, which the server never sees, so the server keeps every typing lease shut on
 * those terminals (a browser draws no guesses there) for as long as the screen keeps saying so. The whole set goes on
 * every change (a tab shown, a pane hidden), again every PRESENCE_HEARTBEAT_MS while it holds any terminal, and empty at
 * quit (`leave`). A report the server never gets is the uncovered-writer residual (docs/terminal-input.md): keys are
 * never held for it. Time is the caller's: it names the next heartbeat (`due`) and calls `fire` then.
 */
import { PRESENCE_HEARTBEAT_MS } from "../../../packages/protocol/screen-presence.ts";
import type { OvisServer } from "./ovis-server.ts";

export interface PresenceOptions {
  readonly server: Pick<OvisServer, "reportPresence">;
  /** the id of the core the screen's link is on */
  readonly core: () => Promise<string>;
  /** the loop's clock, in ms */
  readonly now: () => number;
  /** this screen's id, which the server keeps the screen's set under */
  readonly screen?: string;
}

export class Presence {
  private readonly screen: string;
  private panes: readonly string[] = [];
  private toldKey: string | null = null;
  private seq = 0;
  private next: number | null = null;
  /** the core the last report was for: a quit still says it after the line went */
  private core: string | null = null;

  constructor(private readonly options: PresenceOptions) {
    this.screen = options.screen ?? crypto.randomUUID();
  }

  /** The terminals the screen shows now: told at once when the set changed. */
  shown(panes: readonly string[]): void {
    this.panes = [...panes];
    if (setKey(this.panes) !== this.toldKey) void this.report();
  }

  /** When the next heartbeat is due, or null while the screen shows nothing. */
  due(): number | null {
    return this.next;
  }

  fire(): void {
    if (this.next !== null && this.options.now() >= this.next) void this.report();
  }

  /** The screen shows nothing any more (quit): settles once the server answered, or the request gave up. */
  leave(): Promise<void> {
    this.panes = [];
    return this.report();
  }

  private async report(): Promise<void> {
    const panes = this.panes;
    const seq = ++this.seq;
    this.toldKey = setKey(panes);
    this.next = panes.length > 0 ? this.options.now() + PRESENCE_HEARTBEAT_MS : null;
    const core = await this.options.core().then((id) => (this.core = id), () => this.core);
    if (core === null) return;
    await this.options.server.reportPresence({ core, screen: this.screen, seq, panes });
  }
}

const setKey = (panes: readonly string[]): string => JSON.stringify([...panes].sort());
