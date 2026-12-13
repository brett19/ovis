import { afterEach, expect, it, mock, spyOn } from "bun:test";
import { stripVTControlCharacters } from "node:util";
import * as herdr from "../herdr/client.ts";
import { freeHermesInput } from "./composer.ts";

afterEach(() => mock.restore());

const hint = "type to steer this turn · Tab queues it for after";
const italic = `\u001b[3m${hint}\u001b[0m`;

// Hermes 0.23.6 hides the lower rule and the ❯ while working on a narrow terminal.
function working(prompt: string, input: string, frame: string): string {
  const compact = prompt === "☤";
  const rule = "─".repeat(compact ? 49 : 100);
  // The one-row placeholder clips to the 47 cells after the compact prompt.
  const body = compact ? input.replace(hint, hint.slice(0, 47)) : input;
  return [
    "❯ an earlier message",
    `── ${frame} 💻 running ──`,
    " ☤ model │ ctx --",
    rule,
    `${prompt} ${body}`,
    ...(compact ? [] : [rule]),
  ].join("\n");
}

function read(before: string, colors: string, live: string, scrolled = false) {
  spyOn(herdr, "paneScrollInfo").mockResolvedValue(scrolled ? { offset_from_bottom: 3, max_offset_from_bottom: 20, viewport_rows: 6 } : null);
  let detection = before;
  spyOn(herdr, "paneRead").mockImplementation(async ({ source }) => {
    const text = source === "visible" ? colors : detection;
    if (source === "visible") detection = live;
    return { text } as Awaited<ReturnType<typeof herdr.paneRead>>;
  });
  return freeHermesInput("p");
}

it.each(["☤", "☤ ❯"])("allows the working Hermes %s hint while the spinner advances", async (prompt) => {
  const live = working(prompt, hint, "⠴");
  await expect(read(working(prompt, hint, "⠼"), working(prompt, italic, "⠦"), live)).resolves.toBe(live);
});

it.each(["☤", "☤ ❯"])("refuses the same words typed into working Hermes %s", async (prompt) => {
  const typed = working(prompt, hint, "⠴");
  await expect(read(typed, typed, typed)).rejects.toMatchObject({ code: "input_draft" });
});

it("refuses a draft typed after the colored read", async () => {
  const colors = working("☤", italic, "⠴");
  await expect(read(stripVTControlCharacters(colors), colors, working("☤", "draft ❯", "⠦"))).rejects.toMatchObject({ code: "input_draft" });
});

it("refuses the hint from a scrolled viewport", async () => {
  const colors = working("☤", italic, "⠴");
  const plain = stripVTControlCharacters(colors);
  await expect(read(plain, colors, plain, true)).rejects.toMatchObject({ code: "input_draft" });
});

it("refuses a composer that changed before the colored read", async () => {
  const colors = working("☤ ❯", italic, "⠴");
  await expect(read(working("☤ ❯", "editing", "⠼"), colors, stripVTControlCharacters(colors))).rejects.toMatchObject({ code: "input_draft" });
});

it.each(["❯", "\n  second line", "first\n  ❯", "\n  ───────────", "❯\n" + "─".repeat(49)])("refuses a compact draft containing %j", async (input) => {
  const draft = working("☤", input, "⠦");
  await expect(read(draft, draft, draft)).rejects.toMatchObject({ code: "input_draft" });
});

it.each(["☤", "☤ ❯"])("keeps a divider and arrow in a multiline %s draft", async (prompt) => {
  for (const tail of ["  ───────────\n  ❯", "──────────────\n☤", "─".repeat(49) + "\n❯"]) {
    const draft = working(prompt, "first\n" + tail, "⠦");
    await expect(read(draft, draft, draft)).rejects.toMatchObject({ code: "input_draft" });
  }
});

it("refuses colors from a different screen height", async () => {
  const colors = working("☤", italic, "⠴");
  const plain = stripVTControlCharacters(colors);
  await expect(read(plain, `older output\n${colors}`, plain)).rejects.toMatchObject({ code: "input_draft" });
});

it("does not take a background color for an italic working hint", async () => {
  const colors = working("☤", "\u001b[48;5;234mdraft\u001b[0m", "⠴");
  const plain = stripVTControlCharacters(colors);
  await expect(read(plain, colors, plain)).rejects.toMatchObject({ code: "input_draft" });
});
