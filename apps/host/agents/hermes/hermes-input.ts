import { ANSI_RE, findLastIndex, SOLID_RULE_RE } from "../../dialogs/shared.ts";

const plainRow = (row: string): string => row.replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, "").replace(ANSI_RE, "");

const BUSY_PROMPT = /^☤(?: |$)/;
const WIDE_COLUMNS = 64;

/** Hermes 0.23.6's classic CLI drops the ❯ and the lower rule below 64 columns while it works.
 * The status bar also has a ☤, above the upper rule. A ❯ typed after the compact prompt is a draft. */
function hermesInputRow(screen: string) {
  const rows = screen.split(/\r?\n/);
  const lines = rows.map(plainRow);
  const bottom = findLastIndex(lines, (line) => line.trim() !== "");
  const prompt = lines.findIndex((line, index) => index > 0 && BUSY_PROMPT.test(line) && SOLID_RULE_RE.test(lines[index - 1]!.trimEnd()));
  if (prompt >= 0) {
    const top = prompt - 1;
    const plain = lines[prompt]!;
    const rule = lines[top]!.trimEnd();
    const wide = rule.length >= WIDE_COLUMNS && /^☤ ❯(?: |$)/.test(plain);
    if (wide ? prompt !== bottom - 1 || lines[bottom]!.trimEnd() !== rule : prompt !== bottom) return null;
    const after = wide ? 2 : 0;
    return { row: rows[prompt]!, plain, after, working: true, top };
  }
  const index = findLastIndex(lines, (line) => line.includes("❯") || BUSY_PROMPT.test(line));
  if (index < 0 || BUSY_PROMPT.test(lines[index]!)) return null;
  return { row: rows[index]!, plain: lines[index]!, after: lines[index]!.indexOf("❯"), working: false, top: 0 };
}

/** Compare the whole working input from its upper rule down, preserving the screen height.
 * Hermes redraws its spinner and status bar above that rule between the text and ANSI reads. */
export function hermesInputScreen(screen: string): string {
  const input = hermesInputRow(screen);
  return input?.working ? screen.split(/\r?\n/).fill("", 0, input.top).join("\n") : screen;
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
  if (colored === null || colored.after !== after || colored.plain.trimEnd() !== plain.trimEnd()) return true;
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
