import { describe, expect, it } from "vite-plus/test";

import {
  catalogSkillInstallInput,
  installedSkillNames,
  installedSkillUses,
  isCatalogSkillInstalled,
  skillCategory,
} from "./skillsCatalog.ts";

describe("catalogSkillInstallInput", () => {
  it("offers no install when the id could carry shell text", () => {
    const install = (source: string, id: string) => catalogSkillInstallInput({ source, id });
    expect(install("owner/repo", "owner/repo/tdd")).toEqual({
      source: "owner/repo",
      skillId: "tdd",
    });
    expect(install("owner/repo", "owner/repo/tdd; rm -rf ~")).toBeNull();
    expect(install("owner/repo", "owner/repo/$(id)")).toBeNull();
    expect(install("owner/repo", "ch:tdd")).toBeNull();
    expect(install("ClawHub", "ch:tdd")).toBeNull();
  });
});

describe("installed skills", () => {
  const skill = { name: "docs:pdf", path: "/home/.agents/skills/pdf/SKILL.md", agents: [] };

  it("matches a listed skill by the folder Install would use", () => {
    const names = installedSkillNames([skill]);
    expect(isCatalogSkillInstalled({ source: "o/r", id: "o/r/pdf" }, names)).toBe(true);
    expect(isCatalogSkillInstalled({ source: "o/r", id: "o/r/docx" }, names)).toBe(false);
  });

  it("adds up uses under the plugin name and the plain one", () => {
    const lastUsedAt = "2026-12-31T00:00:00.000Z";
    const usage = [
      { name: "docs:pdf", uses: 2, lastUsedAt },
      { name: "pdf", uses: 3, lastUsedAt },
      { name: "pdf-old", uses: 9, lastUsedAt },
    ];
    expect(installedSkillUses(skill, usage)).toBe(5);
  });
});

describe("skillCategory", () => {
  it("goes by the name before the description", () => {
    expect(skillCategory({ name: "web-design-guidelines", description: "Check your code" })).toBe(
      "design",
    );
    expect(skillCategory({ name: "grilling", description: "Research a plan" })).toBe("research");
    expect(skillCategory({ name: "grilling" })).toBeNull();
  });
});
