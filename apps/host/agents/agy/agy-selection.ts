import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import { paneRead } from "../../herdr/client.ts";
import { agyFreshSession, resolveAgyStore } from "./agy-store.ts";

/** Private generation for pane writes and card IDs. Not a session-addressable transport. */
export async function agySelection(paneId: string): Promise<string | null> {
  const pane = { agent: "agy", pane_id: paneId };
  const store = await resolveAgyStore(pane);
  if (store) {
    const file = statSync(store.path, { throwIfNoEntry: false, bigint: true });
    if (!file?.isFile()) return null;
    return createHash("sha256").update(JSON.stringify([
      store.pid, store.started, store.session, store.path, String(file.dev), String(file.ino),
    ])).digest("hex");
  }
  // A proven unused process may accept its first message, but never inherit a queued
  // message or answer from a conversation whose lock just disappeared.
  const screen = await paneRead({ paneId, source: "detection", format: "text" });
  return agyFreshSession(pane, screen.text);
}
