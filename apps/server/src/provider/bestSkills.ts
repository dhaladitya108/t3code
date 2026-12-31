import {
  type CatalogSkill,
  GITHUB_SKILL_SOURCE_PATTERN,
  SKILL_ID_PATTERN,
} from "@t3tools/contracts/skillsCatalog";

import { isTrustedSkillSource } from "./skillTrust.ts";

const DESCRIPTION_MAX_LENGTH = 300;

/** Rows of a CSV file. A quoted field can hold commas, line breaks and doubled quotes. */
function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  for (const [, quoted, plain = "", end] of text.matchAll(
    /(?:"((?:[^"]|"")*)"|([^",\r\n]*))(,|\r?\n|$)/g,
  )) {
    row.push(quoted === undefined ? plain : quoted.replaceAll('""', '"'));
    if (end === ",") continue;
    if (row.length > 1 || row[0] !== "") rows.push(row);
    row = [];
  }
  return rows;
}

function count(value: string | undefined): number | undefined {
  return value !== undefined && /^\d{1,15}$/.test(value) ? Number(value) : undefined;
}

/**
 * The daily Top 100 from github.com/LinklyAI/best-skills, in rank order. Keeps what Install can
 * fetch: the rest is on sites with installers of their own. Ranks count only the skills kept.
 */
export function parseBestSkills(csv: string): CatalogSkill[] {
  const [header = [], ...rows] = parseCsv(csv);
  return rows
    .map((cells) => Object.fromEntries(header.map((key, index) => [key, cells[index]?.trim()])))
    .flatMap(({ platform, skill = "", source_skillssh: source = "", ...field }) => {
      if (platform !== "skills.sh" || !GITHUB_SKILL_SOURCE_PATTERN.test(source)) return [];
      if (!SKILL_ID_PATTERN.test(skill)) return [];
      const id = `${source}/${skill}`;
      const installs = count(field.installs_skillssh);
      const description = field.description?.slice(0, DESCRIPTION_MAX_LENGTH).trim();
      return [
        {
          id,
          source,
          name: skill,
          official: false,
          trusted: isTrustedSkillSource(source),
          url: `https://www.skills.sh/${id}`,
          ...(installs === undefined ? {} : { installs }),
          ...(description ? { description } : {}),
        },
      ];
    })
    .map((skill, index) => ({ ...skill, rank: index + 1 }));
}
