import { ChevronDown, ChevronUp } from "lucide-react";
import { type ReactNode, useCallback, useLayoutEffect, useRef, useState } from "react";
import { useT } from "../lib/i18n.ts";
import "./NoticeSlot.css";

interface NoticeSlotProps {
  readonly children: ReactNode;
}

/**
 * Consolidates pane-column notices into one compact toast/status slot so multiple active notices
 * never stack into a banner wall above the terminal/chat pane while keeping every message and
 * action reachable via cycling or expanding.
 */
export function NoticeSlot({ children }: NoticeSlotProps) {
  const t = useT();
  const itemsRef = useRef<HTMLDivElement>(null);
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
    const clamped = nextCount === 0 ? 0 : Math.min(currentIndex, nextCount - 1);
    if (clamped !== currentIndex) setIndex(clamped);
    for (let i = 0; i < nodes.length; i += 1) {
      const folded = !isExpanded && i !== clamped;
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
