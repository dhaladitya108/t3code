import {
  type CatalogSkill,
  GITHUB_SKILL_SOURCE_PATTERN,
  type InstalledSkill,
  SKILL_ID_PATTERN,
  type SkillInstallInput,
  type SkillUsage,
} from "@t3tools/contracts/skillsCatalog";

import { providerSkillSearchText } from "./providerSkills.ts";

export function filterInstalledSkills(
  skills: ReadonlyArray<InstalledSkill>,
  query: string,
): ReadonlyArray<InstalledSkill> {
  const text = providerSkillSearchText(query.trim());
  if (text === "") return skills;
  return skills.filter(({ name, displayName, description }) =>
    [name, displayName, description].some((value) => providerSkillSearchText(value).includes(text)),
  );
}

/** Null when the skills CLI can't install from the source, which must be a GitHub repo. */
export function catalogSkillInstallInput({
  id,
  source,
}: Pick<CatalogSkill, "id" | "source">): SkillInstallInput | null {
  if (!GITHUB_SKILL_SOURCE_PATTERN.test(source) || !id.startsWith(`${source}/`)) return null;
  const skillId = id.slice(source.length + 1);
  return SKILL_ID_PATTERN.test(skillId) ? { source, skillId } : null;
}

export const SKILL_CATEGORIES = [
  "design",
  "coding",
  "review",
  "browser",
  "data",
  "media",
  "research",
  "writing",
] as const;
export type SkillCategory = (typeof SKILL_CATEGORIES)[number];

// The first match wins, so the narrow ones come first. skills.sh has no categories of its own.
const CATEGORY_WORDS: ReadonlyArray<readonly [SkillCategory, RegExp]> = [
  ["browser", /\b(?:browser|playwright|puppeteer|chrome|scrap(?:e|ing)|crawl)/],
  ["media", /\b(?:video|audio|image|photo|remotion|music|speech|avatar|hyperframes|media)/],
  ["data", /\b(?:sql|postgres\w*|supabase|database|prisma|analytics|spreadsheet|csv|dataviz)/],
  ["review", /\b(?:review|audit|security|lint|debug|test(?:s|ing)?|tdd|diagnos)/],
  ["design", /\b(?:design|ui|ux|figma|css|tailwind|frontend|animation|layout|brand)/],
  ["research", /\b(?:research|search|find-skills|investigat)/],
  ["writing", /\b(?:writ(?:e|ing)|docs?|documentation|copy|blog|seo|marketing|slides|pdf)/],
  [
    "coding",
    /\b(?:code|coding|react|next|api|deploy|git|typescript|python|cli|sdk|azure|cloud|agent)/,
  ],
];

/** A guess from its name, then from what it says it does. */
export function skillCategory(
  skill: Pick<CatalogSkill, "name" | "description">,
): SkillCategory | null {
  for (const text of [skill.name, skill.description ?? ""]) {
    const match = CATEGORY_WORDS.find(([, words]) => words.test(text.toLowerCase()));
    if (match) return match[0];
  }
  return null;
}

const skillFolder = (path: string) => path.split(/[\\/]/).at(-2) ?? "";

/** The names Install would refuse because a skill already has them. */
export function installedSkillNames(skills: ReadonlyArray<InstalledSkill>): ReadonlySet<string> {
  return new Set(skills.map(({ path }) => skillFolder(path).toLowerCase()));
}

export function isCatalogSkillInstalled(
  skill: Pick<CatalogSkill, "id" | "source">,
  names: ReadonlySet<string>,
): boolean {
  return names.has(skill.id.slice(skill.source.length + 1).toLowerCase());
}

/** Logs name a plugin's skill with or without its plugin, as in `docs:pdf` and `pdf`. */
export function installedSkillUses(
  skill: Pick<InstalledSkill, "name" | "path">,
  usage: ReadonlyArray<SkillUsage>,
): number {
  const names = new Set([skill.name.toLowerCase(), skillFolder(skill.path).toLowerCase()]);
  return usage
    .filter(({ name }) => names.has(name.toLowerCase()))
    .reduce((total, { uses }) => total + uses, 0);
}
