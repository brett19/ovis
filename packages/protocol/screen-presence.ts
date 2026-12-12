/**
 * An Ovis TUI's presence on its PC: the terminals it shows now. The TUI types into its own hc channel, which the PC's
 * server never sees, so instead of passing each key through the server's write gate it says where it is: while a TUI
 * shows a terminal, the server grants and renews no typing lease on it (apps/host/terminal/screen-presence.ts), and a
 * browser draws no guesses there. A report is the whole set, so attach, detach and heartbeat are one call.
 */

/** A report holds for this long from when the server heard it; a TUI that stops reporting (it crashed) is gone after it. */
export const PRESENCE_TTL_MS = 3_000;
/** How often a TUI that shows terminals says so again: well inside the TTL, so one lost report never lets it lapse. */
export const PRESENCE_HEARTBEAT_MS = 1_000;
/** The most terminals one report names. */
export const PRESENCE_PANES_MAX = 256;

/**
 * One report: screen `screen` (its own id) on core `core` shows exactly `panes` now. `seq` grows with every report of a
 * screen, so a report that arrives after a newer one changes nothing.
 */
export interface PresenceReport {
  readonly core: string;
  readonly screen: string;
  readonly seq: number;
  readonly panes: readonly string[];
}
