import { describe, expect, it } from "bun:test";
import { CLAUDE_LIVE_TEXT_CLEAR_MS, ClaudeLiveText, continueDrawnReply, drawnReplyText, readClaudeScreen, recordedBlock } from "./claude-live-text.ts";
import type { ConversationTurn, ServerMessage } from "../../../../packages/protocol/protocol.ts";

const RULE = "─".repeat(60);
const BOX = [RULE, "❯ ", RULE, "  ⏵⏵ auto mode on (shift+tab to cycle) · esc to interrupt · ← for agents"];
const IDLE_BOX = [RULE, "❯ ", RULE, "  ⏵⏵ auto mode on (shift+tab to cycle)"];
const EFFORT = `${" ".repeat(40)}◐ medium · /effort`;
const PROMPT = ["❯ Write about lighthouses", ""];

/** A screen as Claude Code 2.1.347 drew it at 120 columns while a reply streamed (recorded 2026-12-14), narrowed. */
function screen(...body: string[]): string {
  return [...PROMPT, ...body, "", "", EFFORT, ...BOX].join("\n");
}

describe("readClaudeScreen", () => {
  it("reads the block Claude is drawing, its paragraphs apart", () => {
    const read = readClaudeScreen(screen(
      "● Before electric light, a lighthouse was a fire",
      "  raised as high as builders could manage.",
      "",
      "  Candles and oil lamps brought the light indoors,",
    ));
    expect(read).toEqual({
      working: true,
      reply: {
        anchor: "Before electric light, a lighthouse was a fire",
        lines: ["Before electric light, a lighthouse was a fire", "raised as high as builders could manage.", "", "Candles and oil lamps brought the light indoors,"],
      },
    });
  });

  it.each([
    ["a spinner under the block: it is done", screen("● Done with that.", "", "✻ Pollinating… (9s · ↓ 714 tokens)")],
    ["a tool call", screen("● Bash(ls -la)", "  ⎿  Running…")],
    ["a tool's output under text", screen("● Looking.", "  ⎿  total 8")],
    ["a collapsed group", screen("● Read 2 files (ctrl+o to expand)")],
    ["only the prompt", screen()],
    ["a tail with something else over it", ["⎿  output", "  more words of a block", "", EFFORT, ...BOX].join("\n")],
  ])("reads no reply under %s", (_name, text) => {
    expect(readClaudeScreen(text).reply).toBeNull();
  });

  it("finds the input box of a named session, whose rule carries the name", () => {
    const named = [`${"─".repeat(50)} my session ─`, ...BOX.slice(1)];
    expect(readClaudeScreen([...PROMPT, "● Half an answer", "", EFFORT, ...named].join("\n"))).toEqual({
      working: true, reply: { anchor: "Half an answer", lines: ["Half an answer"] },
    });
  });

  it("says when no turn runs", () => {
    expect(readClaudeScreen([...PROMPT, "● All done.", "", ...IDLE_BOX].join("\n"))).toEqual({ working: false, reply: null });
    expect(readClaudeScreen("no box here")).toEqual({ working: false, reply: null });
  });

  it("reads the tail of a block taller than the screen, from the top row", () => {
    const read = readClaudeScreen(["  the middle of a long answer", "  and its newest line", "", EFFORT, ...BOX].join("\n"));
    expect(read.reply).toEqual({ anchor: null, lines: ["the middle of a long answer", "and its newest line"] });
  });
});

it("joins wrapped Chinese, Japanese and Korean lines and keeps others apart", () => {
  expect(drawnReplyText(["one two", "three", "", "灯台は火を", "高く掲げた", "", "next"])).toBe("one two\nthree\n\n灯台は火を高く掲げた\n\nnext");
});

it("continues a block whose start scrolled off from where the screen's lines meet it", () => {
  expect(continueDrawnReply(["a", "b", "c", "d"], ["c", "d", "e"])).toEqual(["a", "b", "c", "d", "e"]);
  expect(continueDrawnReply(["a", "b", "c", "d"], ["x", "y"])).toBeNull();
});

type Delta = Extract<ServerMessage, { type: "conversation-delta" }>;

const user: ConversationTurn = { role: "user", ts: "1", parts: [{ kind: "text", text: "Tell me" }] };
const answer = (...parts: ConversationTurn["parts"]): ConversationTurn => ({ role: "assistant", ts: "2", parts });

function reader() {
  let now = 0;
  const frames: Delta[] = [];
  let delivered = true;
  let turns: ConversationTurn[] = [user];
  const live = new ClaudeLiveText({
    wanted: () => ["p"], idle: () => false, read: async () => "", turns: () => turns,
    emit: (frame) => { frames.push(frame); return delivered; }, now: () => now,
  });
  return {
    frames,
    see: (text: string, at = now) => { now = at; live.saw("p", readClaudeScreen(text)); },
    record: (next: ConversationTurn[]) => { turns = next; live.recorded("p"); },
    drop: (value: boolean) => { delivered = !value; },
  };
}

describe("ClaudeLiveText", () => {
  it("sends the lines Claude adds as ordinary live text under one item, and nothing when none were", () => {
    const { frames, see } = reader();
    see(screen("● First line"));
    see(screen("● First line"));
    see(screen("● First line", "  second line"));
    expect(frames.map((frame) => frame.delta)).toEqual(["First line", "\nsecond line"]);
    expect(frames.every((frame) => frame.kind === "text" && frame.item_id === frames[0]!.item_id && !("approx" in frame))).toBe(true);
  });

  it("sends the whole block under a new item when a drawn line changed", () => {
    const { frames, see } = reader();
    see(screen("● First line", "  half a"));
    see(screen("● First line", "  half a sentence"));
    see(screen("● First line", "  redrawn"));
    expect(frames.map((frame) => frame.delta)).toEqual(["First line\nhalf a", " sentence", "First line\nredrawn"]);
    expect(frames[2]!.item_id).not.toBe(frames[0]!.item_id);
  });

  it("starts a new item for the next block and never sends a finished one again", () => {
    const { frames, see } = reader();
    see(screen("● First block"));
    see(screen("● First block", "", "✻ Thinking…"));
    see(screen("● First block"));
    see(screen("● First block", "", "● Second block"));
    expect(frames.map((frame) => frame.delta)).toEqual(["First block", "Second block"]);
    expect(frames[0]!.item_id).not.toBe(frames[1]!.item_id);
  });

  it("keeps a long block going from the screen's tail", () => {
    const { frames, see } = reader();
    see(screen("● one", "  two", "  three"));
    see(["  two", "  three", "  four", "", EFFORT, ...BOX].join("\n"));
    expect(frames.at(-1)!.delta).toBe("\nfour");
  });

  it("sends the recorded text in place of the drawn one once the session file has it, then never the drawn one", () => {
    const { frames, see, record } = reader();
    see(screen("● Before electric light, a lighthouse", "  was a fire."));
    record([user, answer({ kind: "thinking", text: "plan" })]);
    expect(frames).toHaveLength(1);
    const text = "Before **electric** light, a lighthouse was a fire.";
    record([user, answer({ kind: "thinking", text: "plan" }, { kind: "text", text })]);
    expect(frames).toHaveLength(2);
    expect(frames[1]).toMatchObject({ kind: "text", delta: text });
    expect(frames[1]!.item_id).not.toBe(frames[0]!.item_id);
    see(screen("● Before electric light, a lighthouse", "  was a fire."));
    record([user, answer({ kind: "text", text })]);
    expect(frames).toHaveLength(2);
  });

  it("clears drawn text once the turn has gone past it, and a reply the file never took after the turn", () => {
    const { frames, see, record } = reader();
    see(screen("● Looking at it now"));
    record([user, answer({ kind: "text", text: "Looking at it now" }, { kind: "tool", name: "bash", input: "ls", output: "", summary: "ls" })]);
    expect(frames.at(-1)).toEqual({ type: "conversation-delta", pane_id: "p", reset: true, kind: "text" });

    const second = reader();
    second.see(screen("● Interrupted mid"), 0);
    const idle = [...PROMPT, "● Interrupted mid", "", ...IDLE_BOX].join("\n");
    second.see(idle, 100);
    second.see(idle, 100 + CLAUDE_LIVE_TEXT_CLEAR_MS - 1);
    expect(second.frames.filter((frame) => frame.reset)).toEqual([]);
    second.see(idle, 100 + CLAUDE_LIVE_TEXT_CLEAR_MS);
    second.see(idle, 200 + CLAUDE_LIVE_TEXT_CLEAR_MS);
    expect(second.frames.filter((frame) => frame.reset)).toEqual([{ type: "conversation-delta", pane_id: "p", reset: true, kind: "text" }]);
    // a new turn may draw a block with the same first line again
    second.see(screen("● Interrupted mid"), 300 + CLAUDE_LIVE_TEXT_CLEAR_MS);
    expect(second.frames.at(-1)!.delta).toBe("Interrupted mid");
  });

  it("sends the whole block again, as a new item, after a Chat missed it", () => {
    const { frames, see, drop } = reader();
    see(screen("● Answer"));
    drop(true);
    see(screen("● Answer", "  more"));
    drop(false);
    see(screen("● Answer", "  more"));
    expect(frames.map((frame) => frame.delta)).toEqual(["Answer", "\nmore", "Answer\nmore"]);
    expect(frames[2]!.item_id).not.toBe(frames[0]!.item_id);
  });
});

it("finds a drawn block among the recorded parts by its letters", () => {
  const text = "Use `bun test`: it runs **every** file.";
  expect(recordedBlock([user, answer({ kind: "text", text })], "Use bun test: it runs every\nfile.")).toEqual({ text });
  expect(recordedBlock([user, answer({ kind: "text", text }, { kind: "tool", name: "bash", input: "", output: "", summary: "" })], "it runs every file")).toBe("stale");
  expect(recordedBlock([user, answer({ kind: "text", text: "Something else" })], "it runs every file")).toBeNull();
  expect(recordedBlock([user], "it runs every file")).toBeNull();
});
