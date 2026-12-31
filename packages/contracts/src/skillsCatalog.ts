import * as Schema from "effect/Schema";

import {
  IsoDateTime,
  NonNegativeInt,
  TrimmedNonEmptyString,
  TrimmedString,
} from "./baseSchemas.ts";
import { ProviderDriverKind, ProviderInstanceId } from "./providerInstance.ts";

export const SKILLS_BROWSE_QUERY_MAX_LENGTH = 120;
/** skills.sh answers no search shorter than this. */
export const SKILLS_BROWSE_QUERY_MIN_LENGTH = 2;

export const SkillsBrowseView = Schema.Literals(["trending", "popular", "top"]);
export type SkillsBrowseView = typeof SkillsBrowseView.Type;

export const SkillsBrowseInput = Schema.Struct({
  view: SkillsBrowseView,
  /** Searches all of skills.sh. An empty query lists the view. */
  query: TrimmedString.check(Schema.isMaxLength(SKILLS_BROWSE_QUERY_MAX_LENGTH)),
});
export type SkillsBrowseInput = typeof SkillsBrowseInput.Type;

export const CatalogSkill = Schema.Struct({
  /** `<source>/<skillId>`. */
  id: TrimmedNonEmptyString,
  /** A GitHub `owner/repo`. */
  source: TrimmedNonEmptyString,
  name: TrimmedNonEmptyString,
  description: Schema.optionalKey(TrimmedNonEmptyString),
  /** Its skills.sh page. */
  url: TrimmedNonEmptyString,
  rank: Schema.optionalKey(NonNegativeInt),
  installs: Schema.optionalKey(NonNegativeInt),
  weeklyInstalls: Schema.optionalKey(NonNegativeInt),
  official: Schema.Boolean,
  /** Whether its publisher is on the list of known ones. */
  trusted: Schema.Boolean,
});
export type CatalogSkill = typeof CatalogSkill.Type;

export const SkillsBrowseResult = Schema.Struct({ skills: Schema.Array(CatalogSkill) });
export type SkillsBrowseResult = typeof SkillsBrowseResult.Type;

export class SkillsBrowseError extends Schema.TaggedError<SkillsBrowseError>()(
  "SkillsBrowseError",
  { message: Schema.String, cause: Schema.optionalKey(Schema.Defect()) },
) {}

/** The skills CLI installs from GitHub repos. Both parts reach a command line, so stay strict. */
export const GITHUB_SKILL_SOURCE_PATTERN =
  /^[A-Za-z0-9][A-Za-z0-9-]*\/(?!\.{1,2}$)[A-Za-z0-9._-]+$/;
export const SKILL_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;

/** In full, because the skills CLI looks up a bare `owner/repo` on the host GH_HOST names. */
export const githubSkillSourceUrl = (source: string) => `https://github.com/${source}`;

export const SkillInstallInput = Schema.Struct({
  source: TrimmedNonEmptyString.check(
    Schema.isMaxLength(200),
    Schema.isPattern(GITHUB_SKILL_SOURCE_PATTERN),
  ),
  skillId: TrimmedNonEmptyString.check(Schema.isMaxLength(200), Schema.isPattern(SKILL_ID_PATTERN)),
});
export type SkillInstallInput = typeof SkillInstallInput.Type;

export class SkillInstallError extends Schema.TaggedError<SkillInstallError>()(
  "SkillInstallError",
  { message: Schema.String, cause: Schema.optionalKey(Schema.Defect()) },
) {}

const SkillFilePath = TrimmedNonEmptyString.check(Schema.isMaxLength(1_024));

/** Asks for one file of a skill. Without `file`, its SKILL.md. */
export const CatalogSkillReadInput = Schema.Struct({
  ...SkillInstallInput.fields,
  file: Schema.optionalKey(SkillFilePath),
});
export type CatalogSkillReadInput = typeof CatalogSkillReadInput.Type;

export const InstalledSkillReadInput = Schema.Struct({
  /** As listed. */
  path: TrimmedNonEmptyString.check(Schema.isMaxLength(4_096)),
  file: Schema.optionalKey(SkillFilePath),
});
export type InstalledSkillReadInput = typeof InstalledSkillReadInput.Type;

export const SkillContents = Schema.Struct({
  files: Schema.Array(Schema.String),
  file: Schema.String,
  text: Schema.String,
  /** Only the start of a long file is sent. */
  truncated: Schema.Boolean,
});
export type SkillContents = typeof SkillContents.Type;

export class SkillReadError extends Schema.TaggedError<SkillReadError>()("SkillReadError", {
  message: Schema.String,
  cause: Schema.optionalKey(Schema.Defect()),
}) {}

/** Names a skill that the skills CLI installed. */
export const ManagedSkillInput = Schema.Struct({
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(200), Schema.isPattern(SKILL_ID_PATTERN)),
});
export type ManagedSkillInput = typeof ManagedSkillInput.Type;

export const SkillUsage = Schema.Struct({
  name: Schema.String,
  uses: NonNegativeInt,
  lastUsedAt: IsoDateTime,
});
export type SkillUsage = typeof SkillUsage.Type;

export const SkillUsageResult = Schema.Struct({
  days: NonNegativeInt,
  skills: Schema.Array(SkillUsage),
});
export type SkillUsageResult = typeof SkillUsageResult.Type;

export const InstalledSkill = Schema.Struct({
  name: TrimmedNonEmptyString,
  displayName: Schema.optionalKey(TrimmedNonEmptyString),
  description: Schema.optionalKey(TrimmedNonEmptyString),
  path: TrimmedNonEmptyString,
  scope: Schema.optionalKey(TrimmedNonEmptyString),
  /** Set when the skills CLI installed it, so it can be updated and removed. */
  managed: Schema.optionalKey(Schema.Struct({ name: Schema.String, source: Schema.String })),
  /** It matches a known fake that installs malware. */
  fake: Schema.optionalKey(Schema.Boolean),
  /** The agents that list this skill, and whether each has it switched on. */
  agents: Schema.Array(
    Schema.Struct({
      instanceId: ProviderInstanceId,
      driver: ProviderDriverKind,
      displayName: Schema.optionalKey(TrimmedNonEmptyString),
      enabled: Schema.Boolean,
    }),
  ),
});
export type InstalledSkill = typeof InstalledSkill.Type;

export const InstalledSkillsResult = Schema.Struct({ skills: Schema.Array(InstalledSkill) });
export type InstalledSkillsResult = typeof InstalledSkillsResult.Type;
