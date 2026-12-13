import { ChevronDown, ChevronUp } from "lucide-react";
import { type ReactNode, useCallback, useLayoutEffect, useRef, useState } from "react";
import { useT } from "../lib/i18n.ts";
import "./NoticeSlot.css";

interface NoticeSlotProps {
  readonly children: ReactNode;
}

const LIVE_DECISION_SELECTOR = [
  ".relay-pairing-layer",
  '[data-testid="relay-pairing-prompt"]',
  ".relay-pairing-left",
  '[data-unconfirmed-pc][data-asking="open"]',
  ".pending-keys",
].join(", ");

const ACTIVE_ALERT_SELECTOR = [
  '[role="alert"]',
  "[data-notice-urgent]",
  '[data-testid="security-notice"].is-security',
  "[data-restore-held]",
  ".pane-notice",
  ".is-exposed",
  ".is-failure",
].join(", ");

const EXPIRED_OR_QUIET_SELECTOR = [
  "[data-unconfirmed-pc]",
  '[data-testid="security-notice"]',
].join(", ");

const MUTATION_ATTRIBUTES = [
  "role",
  "data-asking",
  "data-security-notice",
  "data-unconfirmed-pc",
  "data-notice-urgent",
  "class",
  "hidden",
];

function matchesAny(node: HTMLElement, selector: string): boolean {
  return node.matches(selector) || node.querySelector(selector) !== null;
}

/**
 * Ranks a notice's urgency:
 *  3 = live actionable decision with an active deadline (e.g. open unconfirmed PC, pending key, pairing)
 *  2 = active error alert or security warning (role="alert", exposure, failure, restore held)
 *  1 = expired decision or quiet status hint (never outranks a live decision or active alert)
 *  0 = informational notice
 */
function noticeUrgency(node: HTMLElement): number {
  if (matchesAny(node, LIVE_DECISION_SELECTOR)) return 3;
  if (matchesAny(node, ACTIVE_ALERT_SELECTOR)) return 2;
  if (matchesAny(node, EXPIRED_OR_QUIET_SELECTOR)) return 1;
  return 0;
}

/**
 * Per-notice identity and content signature (never DOM-node identity).
 * Normalizes ticking countdown numbers so 1-second timer updates do not re-trigger promotion
 * after a user pages away, while any new key, downgrade, or error message produces a new signature.
 */
function noticeSignature(node: HTMLElement): string {
  const attrs = [
    node.tagName,
    node.getAttribute("role") ?? "",
    node.getAttribute("data-testid") ?? "",
    node.getAttribute("data-unconfirmed-pc") ?? "",
    node.getAttribute("data-asking") ?? "",
    node.getAttribute("data-security-notice") ?? "",
    node.getAttribute("data-notice-urgent") ?? "",
    node.className,
  ].join("|");
  const stableText = (node.textContent ?? "")
    .replace(/\b\d+\s*(?:s|sec|secs|second|seconds|min|mins|minute|minutes)\b/gi, "#")
    .replace(/\s+/g, " ")
    .trim();
  return `${attrs}::${stableText}`;
}

/**
 * Consolidates pane-column notices into one compact toast/status slot so multiple active notices
 * never stack into a banner wall above the terminal/chat pane while keeping every message and
 * action reachable via cycling or expanding. Live timed decisions outrank expired/informational
 * notices and promote immediately by per-notice identity and urgency, including urgent updates
 * arriving on an existing folded element.
 */
export function NoticeSlot({ children }: NoticeSlotProps) {
  const t = useT();
  const itemsRef = useRef<HTMLDivElement>(null);
  const knownSignaturesRef = useRef<Set<string>>(new Set());
  const shownSignaturesRef = useRef<Set<string>>(new Set());
  const prevCountRef = useRef(0);
  const initializedRef = useRef(false);
  const userNavRef = useRef(false);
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

    const signatures = nodes.map(noticeSignature);
    const urgencies = nodes.map(noticeUrgency);
    const isUserNav = userNavRef.current;
    userNavRef.current = false;

    let targetIndex = nextCount === 0 ? 0 : Math.min(currentIndex, nextCount - 1);

    if (!initializedRef.current) {
      // On initial mount, ensure a live timed decision is never hidden behind an expired or lower-priority item.
      const firstLive = urgencies.findIndex((level) => level === 3);
      if (firstLive >= 0) targetIndex = firstLive;
    } else if (!isUserNav && nextCount > 0) {
      // 1. Promote the highest-urgency newly arrived or newly updated urgent notice (Tier 3 strictly beats Tier 2).
      let bestIdx = -1;
      let bestUrgency = 1;
      for (let i = 0; i < nodes.length; i += 1) {
        const sig = signatures[i]!;
        const urgency = urgencies[i]!;
        if (urgency > bestUrgency && !knownSignaturesRef.current.has(sig)) {
          bestUrgency = urgency;
          bestIdx = i;
        }
      }
      if (bestIdx >= 0) {
        targetIndex = bestIdx;
      } else if ((urgencies[targetIndex] ?? 0) < 3) {
        // 2. If the active slot does not hold a live decision and another live decision has not
        // yet been shown (e.g. two live decisions arrived together and the first resolved or expired),
        // promote the unseen live decision immediately.
        const unseenLive = nodes.findIndex((_, i) => urgencies[i] === 3 && !shownSignaturesRef.current.has(signatures[i]!));
        if (unseenLive >= 0) targetIndex = unseenLive;
      }
    }

    knownSignaturesRef.current = new Set(signatures);
    prevCountRef.current = nextCount;
    initializedRef.current = true;

    if (targetIndex !== currentIndex) setIndex(targetIndex);
    for (let i = 0; i < nodes.length; i += 1) {
      const folded = !isExpanded && i !== targetIndex;
      if (folded) {
        nodes[i]!.setAttribute("data-notice-folded", "true");
      } else {
        nodes[i]!.removeAttribute("data-notice-folded");
        shownSignaturesRef.current.add(signatures[i]!);
      }
    }
  }, []);

  useLayoutEffect(() => {
    sync(index, expanded);
    const host = itemsRef.current;
    if (!host || typeof MutationObserver === "undefined") return;
    const observer = new MutationObserver(() => sync(index, expanded));
    observer.observe(host, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: MUTATION_ATTRIBUTES,
    });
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
                onClick={() => { userNavRef.current = true; setIndex((current) => (current - 1 + count) % count); }}
              >
                <ChevronUp aria-hidden="true" />
              </button>
              <button
                type="button"
                className="icon-button notice-slot-step"
                aria-label={t("Next notice")}
                title={t("Next notice")}
                onClick={() => { userNavRef.current = true; setIndex((current) => (current + 1) % count); }}
              >
                <ChevronDown aria-hidden="true" />
              </button>
            </>
          )}
          <button
            type="button"
            className="notice-slot-toggle"
            aria-expanded={expanded}
            onClick={() => { userNavRef.current = true; setExpanded((open) => !open); }}
          >
            {expanded ? t("Collapse") : t("Show all")}
          </button>
        </div>
      )}
    </div>
  );
}
