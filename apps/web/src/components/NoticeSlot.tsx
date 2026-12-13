import { ChevronDown, ChevronUp } from "lucide-react";
import { type ReactNode, useCallback, useLayoutEffect, useRef, useState } from "react";
import { useT } from "../lib/i18n.ts";
import "./NoticeSlot.css";

interface NoticeSlotProps {
  readonly children: ReactNode;
}

const URGENT_NOTICE_SELECTOR = [
  '[role="alert"]',
  "[data-notice-urgent]",
  ".relay-pairing-layer",
  '[data-testid="relay-pairing-prompt"]',
  ".relay-pairing-left",
  ".pending-keys",
  "[data-unconfirmed-pc]",
  '[data-testid="security-notice"]',
  "[data-restore-held]",
  ".pane-notice",
  ".is-exposed",
  ".is-failure",
].join(", ");

function isUrgentNotice(node: HTMLElement): boolean {
  return node.matches(URGENT_NOTICE_SELECTOR) || node.querySelector(URGENT_NOTICE_SELECTOR) !== null;
}

/**
 * Consolidates pane-column notices into one compact toast/status slot so multiple active notices
 * never stack into a banner wall above the terminal/chat pane while keeping every message and
 * action reachable via cycling or expanding. Any newly arrived urgent, timed, or error notice
 * takes the active slot immediately so time-sensitive decisions and alerts are never hidden.
 */
export function NoticeSlot({ children }: NoticeSlotProps) {
  const t = useT();
  const itemsRef = useRef<HTMLDivElement>(null);
  const seenRef = useRef<WeakSet<HTMLElement>>(new WeakSet());
  const initializedRef = useRef(false);
  const [count, setCount] = useState(0);
  const [index, setIndex] = useState(0);
  const [expanded, setExpanded] = useState(false);

  const sync = useCallback((currentIndex: number, isExpanded: boolean): void => {
    const host = itemsRef.current;
    if (!host) return;
    const nodes = [...host.children].filter((node): node is HTMLElement => node instanceof HTMLElement && !node.hidden);
    const nextCount = nodes.length;
    setCount((prev) => (prev === nextCount ? prev : nextCount));
    if (nextCount <= 1 && isExpanded) setExpanded(false);

    let urgentArrival = -1;
    if (initializedRef.current) {
      for (let i = 0; i < nodes.length; i += 1) {
        if (!seenRef.current.has(nodes[i]!) && isUrgentNotice(nodes[i]!)) {
          urgentArrival = i;
          break;
        }
      }
    }
    for (const node of nodes) seenRef.current.add(node);
    initializedRef.current = true;

    const targetIndex = urgentArrival >= 0
      ? urgentArrival
      : nextCount === 0
        ? 0
        : Math.min(currentIndex, nextCount - 1);
    if (targetIndex !== currentIndex) setIndex(targetIndex);
    for (let i = 0; i < nodes.length; i += 1) {
      const folded = !isExpanded && i !== targetIndex;
      if (folded) nodes[i]!.setAttribute("data-notice-folded", "true");
      else nodes[i]!.removeAttribute("data-notice-folded");
    }
  }, []);

  useLayoutEffect(() => {
    sync(index, expanded);
    const host = itemsRef.current;
    if (!host || typeof MutationObserver === "undefined") return;
    const observer = new MutationObserver(() => sync(index, expanded));
    observer.observe(host, { childList: true });
    return () => observer.disconnect();
  }, [children, index, expanded, sync]);

  const activeIndex = count === 0 ? 0 : Math.min(index, count - 1);

  return (
    <div
      className="notice-slot"
      role="region"
      aria-label={t("Notices")}
      data-count={count}
      data-expanded={expanded ? "true" : undefined}
    >
      <div className="notice-slot-items" ref={itemsRef}>
        {children}
      </div>
      {count > 1 && (
        <div className="notice-slot-controls">
          <span className="notice-slot-counter" aria-live="polite">{`${activeIndex + 1} / ${count}`}</span>
          {!expanded && (
            <>
              <button
                type="button"
                className="icon-button notice-slot-step"
                aria-label={t("Previous notice")}
                title={t("Previous notice")}
                onClick={() => setIndex((current) => (current - 1 + count) % count)}
              >
                <ChevronUp aria-hidden="true" />
              </button>
              <button
                type="button"
                className="icon-button notice-slot-step"
                aria-label={t("Next notice")}
                title={t("Next notice")}
                onClick={() => setIndex((current) => (current + 1) % count)}
              >
                <ChevronDown aria-hidden="true" />
              </button>
            </>
          )}
          <button
            type="button"
            className="notice-slot-toggle"
            aria-expanded={expanded}
            onClick={() => setExpanded((open) => !open)}
          >
            {expanded ? t("Collapse") : t("Show all")}
          </button>
        </div>
      )}
    </div>
  );
}
