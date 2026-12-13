import { HERMES_RULE_RE, HERMES_SPINNER_RULE_RE, HERMES_STATUS_BAR, hermesInputLine } from "../../dialogs/hermes.ts";
import { ANSI_RE, findLastIndex } from "../../dialogs/shared.ts";

const plainRow = (row: string): string => row.replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, "").replace(ANSI_RE, "");

// Hermes caps the editor at eight rows. Line zero, the only row with a real prompt, can scroll off.
const MAX_INPUT_ROWS = 8;
const IDLE_RULE = /^(?:─{8,}|─+ .+ ─)$/u;
const IDLE_PROMPT = /^ *(?:[a-z0-9][a-z0-9_-]{0,63} )?❯(?: |$)/u;

/** Hermes 0.23.6 draws its status above the classic composer and below the modern one.
 * An image badge or a second input row moves the prompt away from its upper rule. */
function hermesInputRow(screen: string) {
  const rows = screen.split(/\r?\n/);
  const lines = rows.map((row) => plainRow(row).trimEnd());
  const prompt = hermesInputLine(lines);
  const plain = lines[prompt] ?? "";
  const working = plain.startsWith("☤ ");
  if (!working && !IDLE_PROMPT.test(plain)) return null;

  const status = findLastIndex(lines, (line) => line.startsWith(HERMES_STATUS_BAR));
  const top = lines[prompt - 1] ?? "";
  const bottom = lines[prompt + 1] ?? "";
  const wide = HERMES_RULE_RE.test(bottom);
  const modern = status === prompt + (wide ? 2 : 1);
  if (modern) {
    if (working !== HERMES_SPINNER_RULE_RE.test(top) || (!working && !IDLE_RULE.test(top))) return null;
  } else if (status >= 0) {
    if (status !== prompt - 2 || !HERMES_RULE_RE.test(top)) return null;
  } else if (working || (wide && top !== bottom)) return null;

  const width = Bun.stringWidth(top);
  if (status >= 0 && wide !== (width >= 64)) return null;
  if (wide && HERMES_RULE_RE.test(top) && bottom !== top) return null;
  if (working && wide && !plain.startsWith("☤ ❯ ")) return null;
  const after = working && !wide ? 0 : plain.indexOf("❯");
  if (plain.slice(after + 1).trim() === "") {
    if (working || (status < 0 && !wide)) return null;
    // A second possible upper rule inside the editor (plus an optional image badge)
    // leaves no way to distinguish a bare idle prompt from a typed arrow.
    const above = lines.slice(Math.max(0, prompt - MAX_INPUT_ROWS - 1), prompt - 1);
    if (above.some(line => IDLE_RULE.test(line) || HERMES_SPINNER_RULE_RE.test(line))) return null;
  }
  // 0.21.5 can show a lone idle hint while attaching, with different amounts of history above it.
  const height = rows.length - (screen.endsWith("\n") ? 1 : 0);
  const frame = status < 0 ? "" : [height, prompt, modern, wide, width].join();
  return { row: rows[prompt]!, plain, after, working, frame };
}

/** Compare the prompt and its position while the upper spinner and status counters redraw. */
export function hermesInputScreen(screen: string): string {
  const input = hermesInputRow(screen);
  return input?.working ? input.frame + "\n" + input.plain : screen;
}

/**
 * A paste would join a draft and Enter would send both as one message. The classic CLI draws its
 * placeholder italic. The TUI starts its hint with a synthetic cursor, a cell with a background
 * color (ui-tui textInput.tsx hintCursorCell). Typed text has neither.
 */
export function hermesInputDraft(live: string, colors: string | null): boolean {
  const input = hermesInputRow(live);
  if (input === null) return true;
  const { plain, after, working } = input;
  if (plain.slice(after + 1).trim() === "") return false;
  const colored = colors === null ? null : hermesInputRow(colors);
  if (colored === null || colored.frame !== input.frame || colored.after !== after || colored.plain !== plain) return true;
  const shown = colored.row;
  let column = 0;
  let italic = false;
  let background = false;
  let decided: boolean | null = null;
  const visit = (text: string): void => {
    for (const character of text) {
      const at = column;
      column += character.length;
      if (decided !== null) return;
      if (at <= after || character.trim() === "" || character === "\u00a0") continue;
      if (background && !working) { decided = false; return; }
      if (!italic) { decided = true; return; }
    }
  };
  const escape = /\u001b(?:\[([0-?]*)[ -/]*([@-~])|\][^\u0007\u001b]*(?:\u0007|\u001b\\)|[@-Z\\-_])/g;
  let offset = 0;
  for (const match of shown.matchAll(escape)) {
    visit(shown.slice(offset, match.index));
    offset = match.index! + match[0].length;
    if (match[2] !== "m") continue;
    const codes = (match[1] || "0").split(";").map((code) => Number(code || 0));
    for (let index = 0; index < codes.length; index++) {
      const code = codes[index]!;
      if (code === 38 || code === 58) index += codes[index + 1] === 5 ? 2 : codes[index + 1] === 2 ? 4 : 0;
      else if (code === 48) { background = true; index += codes[index + 1] === 5 ? 2 : codes[index + 1] === 2 ? 4 : 0; }
      else if (code === 0) { italic = false; background = false; }
      else if (code === 3) italic = true;
      else if (code === 23) italic = false;
      else if (code === 49) background = false;
      else if ((code >= 40 && code <= 47) || (code >= 100 && code <= 107)) background = true;
    }
  }
  visit(shown.slice(offset));
  // every character italic: the classic CLI's placeholder
  return decided ?? false;
}
