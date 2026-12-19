import { useEffect, useState } from "react";
import type { ConversationRefresh } from "../lib/conversationRefresh.ts";
import { useT } from "../lib/i18n.ts";
import { formatWorkElapsed } from "../lib/workBlocks.ts";

/** a read this quick is not worth a word: most come back sooner */
const SHOWN_AFTER_MS = 600;
/** past this, the read is late enough to call delayed */
const DELAYED_AFTER_MS = 5_000;

/**
 * Says when the PC has told this Chat its conversation changed and the new content has not arrived yet, so a Chat that
 * is behind is not mistaken for an agent that stopped. Nothing shows while the Chat is up to date: an agent shown
 * working with no such line is itself slow, not this Chat.
 */
export function ChatUpdating({ refresh }: { refresh: ConversationRefresh }) {
  const t = useT();
  const [since, setSince] = useState<number | null>(null);
  const [now, setNow] = useState(() => performance.now());
  useEffect(() => refresh.onUnanswered(setSince), [refresh]);
  useEffect(() => {
    if (since === null) return;
    setNow(performance.now());
    const timer = window.setInterval(() => setNow(performance.now()), 500);
    return () => window.clearInterval(timer);
  }, [since]);
  const waited = since === null ? 0 : now - since;
  if (since === null || waited < SHOWN_AFTER_MS) return null;
  return <p className={`chat-inline-state chat-updating${waited >= DELAYED_AFTER_MS ? " is-delayed" : ""}`} role="status">
    {waited < DELAYED_AFTER_MS
      ? t("Updating conversation…")
      : t("Conversation update delayed · {time}", { time: formatWorkElapsed(Math.round(waited / 1000)) })}
  </p>;
}
