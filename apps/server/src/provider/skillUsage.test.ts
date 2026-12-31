import { describe, expect, it } from "vite-plus/test";

import { claudeSkillUses, codexSkillUses } from "./skillUsage.ts";

const at = "2026-12-31T00:00:00.000Z";
const claude = (content: unknown) =>
  claudeSkillUses(JSON.stringify({ timestamp: at, message: { content } })).map(({ name }) => name);
const codex = (type: string, text: string) =>
  codexSkillUses(
    JSON.stringify({ timestamp: at, payload: { type, call_id: "c", arguments: text } }),
  ).map(({ name }) => name);

describe("skill uses in chat logs", () => {
  it("counts skills Claude Code ran, not talk about them", () => {
    expect(claude([{ type: "tool_use", id: "t", name: "Skill", input: { skill: "tdd" } }])).toEqual(
      ["tdd"],
    );
    expect(
      claude("<command-message>pr</command-message>\n<command-name>/pr</command-name>"),
    ).toEqual(["pr"]);
    expect(claude("The log has <command-name>/pr</command-name> in it")).toEqual([]);
    expect(
      claude([{ type: "text", text: '"name":"Skill" and <command-name>/pr</command-name>' }]),
    ).toEqual([]);
    expect(claudeSkillUses('{"name":"Skill"')).toEqual([]);
  });

  // Slow matching would run into the test timeout.
  it("reads a huge command", () => {
    expect(codex("function_call", `${"a".repeat(2_000_000)} x/tdd/SKILL.md`)).toEqual(["tdd"]);
  });

  it("counts skill files Codex opened, not lists or searches", () => {
    expect(codex("function_call", "cat ~/.agents/skills/tdd/SKILL.md")).toEqual(["tdd"]);
    expect(codex("message", "skills/tdd/SKILL.md")).toEqual([]);
    expect(codex("function_call", "a/SKILL.md b/SKILL.md c/SKILL.md d/SKILL.md")).toEqual([]);
  });
});
