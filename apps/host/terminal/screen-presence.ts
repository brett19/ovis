import { PRESENCE_TTL_MS, type PresenceReport } from "../../../packages/protocol/screen-presence.ts";
import { type LeaseClock, realClock, typingLeases, type TypingLeases } from "./typing-lease.ts";

interface Shown {
  seq: number;
  panes: ReadonlySet<string>;
  /** stops the report's lapse after PRESENCE_TTL_MS */
  stop: () => void;
}

/**
 * Which panes each Ovis TUI on this PC shows (packages/protocol/screen-presence.ts), and through that, where the typing
 * lease stays shut (TypingLeases.show). A report replaces its screen's set and holds for PRESENCE_TTL_MS: a screen that
 * stops reporting lapses then, its panes free again. A report older than the screen's last (a lower `seq`) changes nothing.
 */
export class ScreenPresence {
  private readonly screens = new Map<string, Shown>();

  constructor(private readonly leases: TypingLeases = typingLeases, private readonly clock: Pick<LeaseClock, "after"> = realClock) {}

  report(report: Omit<PresenceReport, "core">): void {
    const before = this.screens.get(report.screen);
    if (before !== undefined && report.seq <= before.seq) return;
    before?.stop();
    const panes = new Set(report.panes);
    const shown: Shown = { seq: report.seq, panes, stop: () => {} };
    this.screens.set(report.screen, shown);
    shown.stop = this.clock.after(PRESENCE_TTL_MS, () => {
      if (this.screens.get(report.screen) !== shown) return;
      this.screens.delete(report.screen);
      this.tell(panes);
    });
    this.tell(new Set([...before?.panes ?? [], ...panes]));
  }

  private tell(panes: ReadonlySet<string>): void {
    for (const pane of panes) this.leases.show(pane, [...this.screens.values()].some((shown) => shown.panes.has(pane)));
  }
}

export const screenPresence = new ScreenPresence();
