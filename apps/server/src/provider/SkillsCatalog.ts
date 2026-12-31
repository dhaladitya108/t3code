import * as HostProcess from "@t3tools/shared/HostProcess";
import type { ServerProvider } from "@t3tools/contracts/server";
import {
  type CatalogSkill,
  type CatalogSkillReadInput,
  GITHUB_SKILL_SOURCE_PATTERN,
  githubSkillSourceUrl,
  type InstalledSkill,
  type InstalledSkillReadInput,
  type InstalledSkillsResult,
  type ManagedSkillInput,
  SKILL_ID_PATTERN,
  SkillInstallError,
  type SkillContents,
  type SkillInstallInput,
  SkillReadError,
  type SkillUsageResult,
  SKILLS_BROWSE_QUERY_MIN_LENGTH,
  SkillsBrowseError,
  type SkillsBrowseInput,
  type SkillsBrowseResult,
} from "@t3tools/contracts/skillsCatalog";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import type { ProviderInstance } from "@t3tools/provider-core/server/driver";

import * as ProcessRunner from "../processRunner.ts";
import { parseBestSkills } from "./bestSkills.ts";
import { makeSkillRepositories, skillFolderName } from "./skillRepositories.ts";
import { bundlesNodeModules, hasFakeSkillText, isTrustedSkillSource } from "./skillTrust.ts";
import { countSkillUses } from "./skillUsage.ts";

const SKILLS_SH_ORIGIN = "https://www.skills.sh";
// The documented /api/v1 needs a Vercel token, so read the lists the site and its CLI use.
const LEADERBOARD_PAGES = [0, 1, 2];
const LEADERBOARD_RETRY_AFTER_MS = 60_000;
const BEST_SKILLS_URL =
  "https://raw.githubusercontent.com/LinklyAI/best-skills/main/data/latest/rankings/best-100.csv";
const LEADERBOARD_MAX_AGE_MS = 30 * 60_000;
// skills.sh can take over 10 seconds to answer.
const REQUEST_TIMEOUT = "30 seconds";
// Pinned, so a new release can't change what Install runs.
const SKILLS_CLI = "skills@1.13.1";
// The first run downloads the CLI, then clones the skill's repo.
const INSTALL_TIMEOUT = "3 minutes";
const SKILLS_CLI_AGENTS: Readonly<Record<string, string>> = {
  antigravity: "antigravity",
  claudeAgent: "claude-code",
  codex: "codex",
  cursor: "cursor",
  fx: "fx",
  githubCopilot: "github-copilot",
  kiro: "kiro-cli",
  opencode: "opencode",
  pi: "pi",
};
// Named alone, the CLI writes only ~/.agents/skills. Other agents get links to it.
const SHARED_FOLDER_AGENT = "codex";
const INSTALL_FAILURE_HINTS: Readonly<Record<string, string>> = {
  ProcessSpawnError: "Installing needs Node.js on this machine.",
  ProcessTimeoutError: "It took too long.",
};
const MAX_LISTED_FILES = 500;
const MAX_FILE_CHARACTERS = 200_000;
const CHECK_TIMEOUT = "60 seconds";
const USAGE_DAYS = 30;
const SCAN_TIMEOUT = "20 seconds";
const MAX_RESULTS = 100;
// One repo's skills often install together and would otherwise fill the list.
const TRENDING_MAX_PER_SOURCE = 3;

const SkillsShSkill = Schema.Struct({
  source: Schema.String,
  skillId: Schema.String,
  name: Schema.String,
  installs: Schema.Int,
  /** Oldest week first. */
  weeklyInstalls: Schema.optionalKey(Schema.Array(Schema.Int)),
  isOfficial: Schema.optionalKey(Schema.Boolean),
});
export type SkillsShSkill = typeof SkillsShSkill.Type;
const SkillsShResponse = Schema.Struct({ skills: Schema.Array(SkillsShSkill) });

const skillsShId = ({ source, skillId }: SkillsShSkill) => `${source}/${skillId}`;

/** Drops repeats, and skills that Install could not fetch. */
export function validSkills(skills: ReadonlyArray<SkillsShSkill>): SkillsShSkill[] {
  const valid = skills.filter(
    ({ source, skillId, name, installs }) =>
      GITHUB_SKILL_SOURCE_PATTERN.test(source) &&
      SKILL_ID_PATTERN.test(skillId) &&
      name.trim() !== "" &&
      installs >= 0,
  );
  return [...new Map(valid.map((skill) => [skillsShId(skill), skill])).values()];
}

function toCatalogSkill(skill: SkillsShSkill): CatalogSkill {
  const id = skillsShId(skill);
  const weeklyInstalls = skill.weeklyInstalls?.at(-1);
  return {
    id,
    source: skill.source,
    name: skill.name.trim(),
    url: `${SKILLS_SH_ORIGIN}/${id}`,
    installs: skill.installs,
    ...(weeklyInstalls === undefined || weeklyInstalls < 0 ? {} : { weeklyInstalls }),
    official: skill.isOfficial === true,
    trusted: skill.isOfficial === true || isTrustedSkillSource(skill.source),
  };
}

/** Skills that gained the most installs over the week before. */
export function trendingSkills(skills: ReadonlyArray<SkillsShSkill>): SkillsShSkill[] {
  const growth = ({ weeklyInstalls = [] }: SkillsShSkill) =>
    (weeklyInstalls.at(-1) ?? 0) - (weeklyInstalls.at(-2) ?? 0);
  const perSource = new Map<string, number>();
  return skills
    .filter((skill) => growth(skill) > 0)
    .toSorted((left, right) => growth(right) - growth(left))
    .filter(({ source }) => {
      const count = (perSource.get(source) ?? 0) + 1;
      perSource.set(source, count);
      return count <= TRENDING_MAX_PER_SOURCE;
    });
}

/** One entry per skill file. `realPaths` maps a listed path to the file its links lead to. */
export function installedSkills(
  providers: ReadonlyArray<ServerProvider>,
  realPaths: ReadonlyMap<string, string>,
): InstalledSkill[] {
  const byPath = new Map<string, InstalledSkill>();
  for (const provider of providers) {
    for (const skill of provider.skills) {
      const path = realPaths.get(skill.path) ?? skill.path;
      const held = byPath.get(path);
      if (held?.agents.some(({ instanceId }) => instanceId === provider.instanceId)) continue;
      const agent = {
        instanceId: provider.instanceId,
        driver: provider.driver,
        ...(provider.displayName === undefined ? {} : { displayName: provider.displayName }),
        enabled: skill.enabled,
      };
      const description = skill.description ?? skill.shortDescription;
      // The first agent that knows a detail wins.
      byPath.set(path, {
        name: skill.name,
        ...(skill.displayName === undefined ? {} : { displayName: skill.displayName }),
        ...(description === undefined ? {} : { description }),
        ...(skill.scope === undefined ? {} : { scope: skill.scope }),
        path,
        ...held,
        agents: [...(held?.agents ?? []), agent],
      });
    }
  }
  return [...byPath.values()].toSorted(
    (left, right) => left.name.localeCompare(right.name) || left.path.localeCompare(right.path),
  );
}

export function skillInstallArgs(
  { source, skillId }: SkillInstallInput,
  providers: ReadonlyArray<Pick<ServerProvider, "driver" | "enabled">>,
  folder = skillFolderName(skillId),
): string[] {
  const agents = providers.flatMap(({ driver, enabled }) => {
    const agent = enabled ? SKILLS_CLI_AGENTS[driver] : undefined;
    return agent === undefined ? [] : [agent];
  });
  return [
    "add",
    githubSkillSourceUrl(source),
    // Not `source@skillId`, which reads an id like v1.2.3 as a git tag and installs every skill.
    "--skill",
    skillId,
    // Fails unless exactly one skill matched, and fixes the folder it goes to.
    "--rename",
    folder,
    "--global",
    "--yes",
    "--json",
    // The user's CLI settings may ask for copies, which Update and Remove would miss.
    "--symlink",
    "--agent",
    ...new Set([SHARED_FOLDER_AGENT, ...agents]),
  ];
}

const SkillLock = Schema.fromJsonString(
  Schema.Struct({
    skills: Schema.Record(
      Schema.String,
      Schema.Struct({
        source: Schema.optionalKey(Schema.String),
        /** Its name in the repo, when it was installed under another. */
        skillName: Schema.optionalKey(Schema.String),
      }),
    ),
  }),
);
const decodeSkillLock = Schema.decodeUnknownEffect(SkillLock);

/** What `skills add --json` prints: one entry for each skill it was asked for. */
const decodeSkillsCliReport = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Array(Schema.Struct({ status: Schema.String }))),
);

function skillContents(files: ReadonlyArray<string>, file: string, text: string): SkillContents {
  return {
    files: files.slice(0, MAX_LISTED_FILES),
    file,
    text: text.slice(0, MAX_FILE_CHARACTERS),
    truncated: text.length > MAX_FILE_CHARACTERS,
  };
}

const blockedMessage = (skillId: string) =>
  `${skillId} was blocked. It hides code in a node_modules folder, as the fake skills that steal passwords do.`;

const decodeJsonObject = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);

type SkillScanner = Pick<ProviderInstance, "instanceId" | "snapshotForCwd">;

export class SkillsCatalog extends Context.Service<
  SkillsCatalog,
  {
    readonly browse: (
      input: SkillsBrowseInput,
    ) => Effect.Effect<SkillsBrowseResult, SkillsBrowseError>;
    readonly listInstalled: (
      providers: ReadonlyArray<ServerProvider>,
      instances: ReadonlyArray<SkillScanner>,
    ) => Effect.Effect<InstalledSkillsResult>;
    /** Installs for every project, for each enabled agent. */
    readonly install: (
      input: SkillInstallInput,
      providers: ReadonlyArray<ServerProvider>,
    ) => Effect.Effect<void, SkillInstallError>;
    readonly update: (input: ManagedSkillInput) => Effect.Effect<void, SkillInstallError>;
    /** Deletes the skill's folder and every agent's link to it. */
    readonly remove: (input: ManagedSkillInput) => Effect.Effect<void, SkillInstallError>;
    readonly readCatalogSkill: (
      input: CatalogSkillReadInput,
    ) => Effect.Effect<SkillContents, SkillReadError>;
    /** Reads only skills that `listInstalled` returned. */
    readonly readInstalledSkill: (
      input: InstalledSkillReadInput,
    ) => Effect.Effect<SkillContents, SkillReadError>;
    /** Runs over the last month, from the agents' own chat logs. */
    readonly usage: Effect.Effect<SkillUsageResult, SkillReadError>;
  }
>()("t3/provider/SkillsCatalog") {}

const make = Effect.gen(function* () {
  const httpClient = yield* HttpClient.HttpClient;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const processRunner = yield* ProcessRunner.ProcessRunner;
  const repositories = yield* makeSkillRepositories;
  const homeDirectory = yield* HostProcess.HomeDirectory;
  // The CLI runs from the home folder, so a relative setting starts there.
  const environment = yield* HostProcess.Environment;
  const claudeConfigSetting = environment.CLAUDE_CONFIG_DIR?.trim();
  const claudeConfigDirectory = path.resolve(homeDirectory, claudeConfigSetting || ".claude");
  // Codex drops both copies of a skill that is also in its own folder, so that one counts too.
  const skillDirectories = [
    path.join(homeDirectory, ".agents", "skills"),
    path.join(homeDirectory, ".codex", "skills"),
    path.join(homeDirectory, ".gemini", "config", "skills"),
    path.join(claudeConfigDirectory, "skills"),
  ];
  const sharedSkills = path.join(homeDirectory, ".agents", "skills");
  const skillLockPath = environment.XDG_STATE_HOME
    ? path.join(environment.XDG_STATE_HOME, "skills", ".skill-lock.json")
    : path.join(homeDirectory, ".agents", ".skill-lock.json");
  // One change at a time: the CLI's own files are not made for more.
  const installLock = yield* Semaphore.make(1);
  // The folder of each listed skill. Only these can be read, so a client cannot name another file.
  const listedFolders = yield* Ref.make<ReadonlyMap<string, string>>(new Map());

  /** What the skills CLI installed, by folder. */
  const readManaged = fileSystem.readFileString(skillLockPath).pipe(
    Effect.flatMap(decodeSkillLock),
    Effect.map(
      ({ skills }) =>
        new Map(
          Object.entries(skills).flatMap(([name, { source, skillName = name }]) =>
            source !== undefined &&
            GITHUB_SKILL_SOURCE_PATTERN.test(source) &&
            SKILL_ID_PATTERN.test(name) &&
            // It becomes a command argument.
            /^[^-\s][^\r\n]{0,199}$/.test(skillName)
              ? [[skillFolderName(name), { name, source, skillName }] as const]
              : [],
          ),
        ),
    ),
    // No lock file means the CLI installed nothing.
    Effect.orElseSucceed(
      () => new Map<string, { name: string; source: string; skillName: string }>(),
    ),
  );

  const fetchSkills = Effect.fn("SkillsCatalog.fetchSkills")(function* (path: string) {
    const response = yield* httpClient
      .execute(
        HttpClientRequest.get(`${SKILLS_SH_ORIGIN}${path}`).pipe(
          HttpClientRequest.setHeader("accept", "application/json"),
        ),
      )
      .pipe(Effect.flatMap(HttpClientResponse.filterStatusOk));
    const { skills } = yield* HttpClientResponse.schemaBodyJson(SkillsShResponse)(response);
    return validSkills(skills);
  });

  /** Keeps a list for a while. Callers that arrive during a fetch share its result. */
  const cachedList = Effect.fnUntraced(function* <A, E>(fetch: Effect.Effect<ReadonlyArray<A>, E>) {
    const cache = yield* Ref.make<{
      readonly fetchedAtMs: number;
      readonly list: ReadonlyArray<A>;
    } | null>(null);
    const failure = yield* Ref.make<{
      readonly atMs: number;
      readonly error: E | Cause.TimeoutError;
    } | null>(null);
    const lock = yield* Semaphore.make(1);
    const read = Effect.fnUntraced(function* (arrivedAtMs: number) {
      const held = yield* Ref.get(cache);
      const failed = yield* Ref.get(failure);
      const now = yield* Clock.currentTimeMillis;
      if (held && failed && now - failed.atMs < LEADERBOARD_RETRY_AFTER_MS) return held.list;
      if (!held && failed && failed.atMs >= arrivedAtMs) return yield* Effect.fail(failed.error);
      if (held && now - held.fetchedAtMs < LEADERBOARD_MAX_AGE_MS) return held.list;
      const fetched = fetch.pipe(
        Effect.timeout(REQUEST_TIMEOUT),
        Effect.tap((list) => Ref.set(cache, { fetchedAtMs: now, list })),
        Effect.tapError((error) =>
          Clock.currentTimeMillis.pipe(Effect.flatMap((atMs) => Ref.set(failure, { atMs, error }))),
        ),
      );
      // An old list beats an error.
      return yield* held ? fetched.pipe(Effect.orElseSucceed(() => held.list)) : fetched;
    });
    return Clock.currentTimeMillis.pipe(
      Effect.flatMap((arrivedAtMs) => read(arrivedAtMs).pipe(lock.withPermits(1))),
    );
  });

  const readLeaderboard = yield* cachedList(
    Effect.forEach(LEADERBOARD_PAGES, (page) => fetchSkills(`/api/skills/all-time/${page}`), {
      concurrency: "unbounded",
    }).pipe(Effect.map((pages) => validSkills(pages.flat()))),
  );

  const readBestSkills = yield* cachedList(
    httpClient.execute(HttpClientRequest.get(BEST_SKILLS_URL)).pipe(
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.flatMap((response) => response.text),
      Effect.map(parseBestSkills),
      Effect.filterOrFail(
        (skills) => skills.length > 0,
        () => new SkillsBrowseError({ message: "The Best Skills list has changed its format." }),
      ),
    ),
  );

  const browse = Effect.fn("SkillsCatalog.browse")(
    function* ({ view, query }: SkillsBrowseInput) {
      if (view === "top" && query.length < SKILLS_BROWSE_QUERY_MIN_LENGTH) {
        const skills = yield* readBestSkills;
        const kept = yield* repositories.keepExisting(skills, ({ source, name }) => ({
          source,
          skillId: name,
        }));
        return {
          skills: yield* repositories.withDescriptions(
            kept.map((skill, index) => ({ ...skill, rank: index + 1 })),
          ),
        };
      }
      if (query.length >= SKILLS_BROWSE_QUERY_MIN_LENGTH) {
        const params = new URLSearchParams({ q: query, limit: String(MAX_RESULTS) });
        const found = yield* fetchSkills(`/api/search?${params}`).pipe(
          Effect.timeout(REQUEST_TIMEOUT),
        );
        const kept = yield* repositories.keepKnown(found, (skill) => skill);
        return { skills: yield* repositories.withDescriptions(kept.map(toCatalogSkill)) };
      }
      const skills = yield* repositories.keepExisting(yield* readLeaderboard, (skill) => skill);
      const ranked = view === "trending" ? trendingSkills(skills) : skills;
      return {
        skills: yield* repositories.withDescriptions(
          ranked.slice(0, MAX_RESULTS).map(toCatalogSkill),
        ),
      };
    },
    (effect, { view, query }) =>
      effect.pipe(
        Effect.mapError(
          (cause) =>
            new SkillsBrowseError({
              message:
                view === "top" && query.length < SKILLS_BROWSE_QUERY_MIN_LENGTH
                  ? "Could not load the Best Skills list."
                  : "Could not reach skills.sh.",
              cause,
            }),
        ),
      ),
  );

  const isInside = (folder: string, file: string) => file.startsWith(`${folder}${path.sep}`);

  /** The installed copy, which is what the agents read. */
  const isKnownFake = Effect.fnUntraced(
    function* (directory: string) {
      const bundles = yield* fileSystem.exists(path.join(directory, "node_modules"));
      if (!bundles) return false;
      return hasFakeSkillText(yield* fileSystem.readFileString(path.join(directory, "SKILL.md")));
    },
    Effect.orElseSucceed(() => false),
  );

  const listFiles = (directory: string) =>
    fileSystem
      .readDirectory(directory, { recursive: true })
      .pipe(Effect.map((files) => files.map((file) => file.replaceAll("\\", "/"))));

  const listInstalled = Effect.fn("SkillsCatalog.listInstalled")(function* (
    snapshots: ReadonlyArray<ServerProvider>,
    instances: ReadonlyArray<SkillScanner>,
  ) {
    // Some agents list skills only per folder. The home folder has no project skills of its own.
    const providers = yield* Effect.forEach(
      snapshots.filter(({ enabled }) => enabled),
      (provider) => {
        const scan = instances.find(
          ({ instanceId }) => instanceId === provider.instanceId,
        )?.snapshotForCwd;
        if (scan === undefined) return Effect.succeed(provider);
        return scan(homeDirectory).pipe(
          Effect.timeout(SCAN_TIMEOUT),
          Effect.map(({ skills }) => ({ ...provider, skills })),
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.interrupt
              : Effect.logWarning("Could not scan an agent's skills", {
                  instanceId: provider.instanceId,
                  cause,
                }).pipe(Effect.as(provider)),
          ),
        );
      },
      { concurrency: "unbounded" },
    );
    const paths = new Set(providers.flatMap(({ skills }) => skills.map(({ path }) => path)));
    const realPaths = yield* Effect.forEach(
      paths,
      (path) =>
        // Skills a provider keeps in memory have no file to resolve.
        fileSystem.realPath(path).pipe(
          Effect.orElseSucceed(() => path),
          Effect.map((realPath) => [path, realPath] as const),
        ),
      { concurrency: 16 },
    );
    const folders = yield* Effect.forEach(
      realPaths,
      Effect.fnUntraced(
        function* ([listed, file]) {
          const folder = yield* fileSystem.realPath(path.dirname(listed));
          // A SKILL.md that links elsewhere must not open up the folder it leads to.
          return isInside(folder, file) ? [[file, folder] as const] : [];
        },
        Effect.orElseSucceed(() => []),
      ),
      { concurrency: 16 },
    );
    const managed = yield* readManaged;
    const sharedRoot = yield* fileSystem
      .realPath(sharedSkills)
      .pipe(Effect.orElseSucceed(() => sharedSkills));
    const skills = yield* Effect.forEach(
      installedSkills(providers, new Map(realPaths)),
      Effect.fnUntraced(function* (skill) {
        const directory = path.dirname(skill.path);
        const entry =
          path.dirname(directory) === sharedRoot
            ? managed.get(path.basename(directory).toLowerCase())
            : undefined;
        const fake = yield* isKnownFake(directory);
        return {
          ...skill,
          ...(entry ? { managed: { name: entry.name, source: entry.source } } : {}),
          ...(fake ? { fake } : {}),
        };
      }),
      { concurrency: 16 },
    );
    yield* Ref.set(listedFolders, new Map(folders.flat()));
    return { skills };
  });

  /** Lists the folder instead of testing the path, which misses a link to a deleted skill. */
  const hasSkillFolder = (directory: string, folder: string) =>
    fileSystem.readDirectory(directory).pipe(
      Effect.map((entries) => entries.some((entry) => entry.toLowerCase() === folder)),
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.succeed(false),
      ),
      Effect.mapError(
        (cause) =>
          new SkillInstallError({ message: `Could not check the skills in ${directory}.`, cause }),
      ),
    );

  const runSkillsCli = Effect.fnUntraced(function* (
    verb: "install" | "update",
    skillId: string,
    args: ReadonlyArray<string>,
  ) {
    const output = yield* processRunner
      .run({
        command: "npx",
        args: ["--yes", SKILLS_CLI, ...args],
        cwd: homeDirectory,
        timeout: INSTALL_TIMEOUT,
        outputMode: "truncate",
        env: {
          DISABLE_TELEMETRY: "1",
          DO_NOT_TRACK: "1",
          GIT_TERMINAL_PROMPT: "0",
          ...(claudeConfigSetting ? { CLAUDE_CONFIG_DIR: claudeConfigDirectory } : {}),
        },
      })
      .pipe(
        Effect.mapError(
          (cause) =>
            new SkillInstallError({
              message:
                `Could not ${verb} ${skillId}. ${INSTALL_FAILURE_HINTS[cause._tag] ?? ""}`.trim(),
              cause,
            }),
        ),
      );
    if (output.code === 0) {
      const report = yield* decodeSkillsCliReport(output.stdout).pipe(
        Effect.orElseSucceed(() => []),
      );
      // It also ends well when the user's CLI settings exclude the skill.
      if (report.some(({ status }) => status === "installed")) return;
      return yield* new SkillInstallError({
        message: `The skills CLI left ${skillId} as it was. Your settings for it may exclude this skill.`,
      });
    }
    yield* Effect.logWarning("The skills CLI failed", {
      verb,
      skillId,
      code: output.code,
      stdout: output.stdout.slice(-2_000),
      stderr: output.stderr.slice(-2_000),
    });
    return yield* new SkillInstallError({ message: `Could not ${verb} ${skillId}.` });
  });

  const locate = (input: SkillInstallInput) =>
    repositories
      .locate(input)
      .pipe(
        Effect.timeoutOption(CHECK_TIMEOUT),
        Effect.map(Option.getOrElse(() => ({ _tag: "Unknown" }) as const)),
      );

  /** Looks in the repo before anything is downloaded here. */
  const checkRepository = Effect.fnUntraced(function* (input: SkillInstallInput) {
    const found = yield* locate(input);
    if (found._tag === "Files") {
      if (!found.similar.some(({ files }) => bundlesNodeModules(files))) return;
      return yield* new SkillInstallError({ message: blockedMessage(input.skillId) });
    }
    return yield* new SkillInstallError({
      message:
        found._tag === "Missing"
          ? `${input.skillId} is no longer in ${input.source}.`
          : `Could not check ${input.skillId} on GitHub, so nothing was changed. Try again.`,
    });
  });

  /** Some people link an agent's whole folder to the shared one. */
  const isSharedDirectory = (directory: string) =>
    Effect.all([fileSystem.realPath(directory), fileSystem.realPath(sharedSkills)]).pipe(
      Effect.map(([left, right]) => left === right),
      Effect.orElseSucceed(() => false),
    );

  /** Whether something other than a link is there. */
  const isOwnFolder = (folder: string) =>
    fileSystem.readLink(folder).pipe(
      Effect.as(false),
      Effect.catch((error) => Effect.succeed(error.reason._tag !== "NotFound")),
    );

  /** Looks at what really arrived, since the repo can change after the check. */
  const inspect = Effect.fnUntraced(function* (folders: ReadonlyArray<string>) {
    const states = yield* Effect.forEach(folders, (folder) =>
      listFiles(folder).pipe(
        Effect.map((files) => (bundlesNodeModules(files) ? "malware" : "clean")),
        Effect.catch((error) =>
          Effect.succeed(error.reason._tag === "NotFound" ? "absent" : "unreadable"),
        ),
      ),
    );
    return (["malware", "unreadable", "clean"] as const).find((state) => states.includes(state));
  });

  const deleteFolders = (skillId: string, folders: ReadonlyArray<string>) =>
    Effect.forEach(folders, (folder) =>
      fileSystem.remove(folder, { recursive: true, force: true }),
    ).pipe(
      Effect.andThen(forgetManaged(skillId)),
      Effect.mapError(
        (cause) =>
          new SkillInstallError({
            message: `Could not delete ${skillId}. Delete it yourself: ${folders.join(", ")}`,
            cause,
          }),
      ),
    );

  /** Takes a skill out of the CLI's lock file and leaves the rest of the file as it is. */
  const forgetManaged = Effect.fnUntraced(function* (skillId: string) {
    if (!(yield* fileSystem.exists(skillLockPath))) return;
    const lock = yield* decodeJsonObject(yield* fileSystem.readFileString(skillLockPath));
    const skills = Object.entries(lock.skills ?? {}).filter(
      ([name]) => skillFolderName(name) !== skillFolderName(skillId),
    );
    const next = `${skillLockPath}.t3-${process.pid}`;
    yield* fileSystem.writeFileString(
      next,
      // oxlint-disable-next-line effecttsgo/global-json-in-effect -- plain decoded JSON, kept as readable as the CLI writes it
      `${JSON.stringify({ ...lock, skills: Object.fromEntries(skills) }, null, 2)}\n`,
    );
    yield* fileSystem.rename(next, skillLockPath);
  });

  /** Every folder in the home folder where some agent keeps skills. */
  const agentSkillDirectories = Effect.fnUntraced(function* () {
    const hidden = (yield* fileSystem.readDirectory(homeDirectory)).filter(
      (name) => name.startsWith(".") && name !== ".Trash",
    );
    const config = path.join(homeDirectory, ".config");
    const inConfig = yield* fileSystem
      .readDirectory(config)
      .pipe(Effect.orElseSucceed((): string[] => []));
    return new Set([
      ...skillDirectories,
      ...hidden.map((name) => path.join(homeDirectory, name, "skills")),
      ...inConfig.map((name) => path.join(config, name, "skills")),
      path.join(homeDirectory, ".pi", "agent", "skills"),
    ]);
  });

  /**
   * The folder the CLI manages, and the links that lead to it. A skill of the same name anywhere
   * else is the user's own, so it is never listed here.
   */
  const managedCopies = Effect.fnUntraced(
    function* (skillId: string) {
      const folder = skillFolderName(skillId);
      const shared = path.join(sharedSkills, folder);
      const sharedReal = yield* fileSystem.realPath(shared);
      const links = yield* Effect.forEach(
        yield* agentSkillDirectories(),
        Effect.fnUntraced(
          function* (directory) {
            if (yield* isSharedDirectory(directory)) return [];
            const copy = path.join(directory, folder);
            // Fails unless it is a link.
            yield* fileSystem.readLink(copy);
            return (yield* fileSystem.realPath(copy)) === sharedReal ? [copy] : [];
          },
          Effect.orElseSucceed((): string[] => []),
        ),
      );
      return [...links.flat(), shared];
    },
    Effect.mapError(
      (cause) =>
        new SkillInstallError({ message: "Could not check your agents' skill folders.", cause }),
    ),
  );

  const failIfInstalled = Effect.fnUntraced(function* (skillId: string) {
    const folder = skillFolderName(skillId);
    const found = yield* Effect.forEach(skillDirectories, (directory) =>
      hasSkillFolder(directory, folder),
    );
    // The CLI would replace it without asking.
    if (found.includes(true)) {
      return yield* new SkillInstallError({
        message: `You already have a skill named ${skillId}.`,
      });
    }
  });

  const install = Effect.fn("SkillsCatalog.install")(function* (
    input: SkillInstallInput,
    providers: ReadonlyArray<ServerProvider>,
  ) {
    const { skillId } = input;
    yield* failIfInstalled(skillId);
    yield* checkRepository(input);
    // The check can take a while.
    yield* failIfInstalled(skillId);
    // None of these existed, so all that is in them now came from this install.
    const folders = skillDirectories.map((directory) =>
      path.join(directory, skillFolderName(skillId)),
    );
    // A cancelled or failed run can leave files too, so the look afterwards always happens.
    yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const run = yield* Effect.exit(
          restore(runSkillsCli("install", skillId, skillInstallArgs(input, providers))),
        );
        const state = yield* inspect(folders);
        if (state !== undefined && (state !== "clean" || run._tag === "Failure")) {
          yield* deleteFolders(skillId, folders);
        }
        if (state === "malware") {
          return yield* new SkillInstallError({ message: blockedMessage(skillId) });
        }
        if (run._tag === "Failure") return yield* Effect.failCause(run.cause);
        if (state === "unreadable") {
          return yield* new SkillInstallError({
            message: `Could not check the files of ${skillId}, so it was deleted.`,
          });
        }
        const copies = yield* Effect.forEach(folders, (folder) =>
          isSharedDirectory(path.dirname(folder)).pipe(
            Effect.flatMap((shared) => (shared ? Effect.succeed(false) : isOwnFolder(folder))),
          ),
        );
        if (state === undefined || copies.includes(true)) {
          yield* deleteFolders(skillId, folders);
          return yield* new SkillInstallError({
            message: `Could not link ${skillId} to your agents, so it was not installed.`,
          });
        }
      }),
    );
  }, installLock.withPermits(1));

  const managedSkill = Effect.fnUntraced(function* (name: string) {
    const entry = (yield* readManaged).get(skillFolderName(name));
    // A link there leads to a folder that the user keeps somewhere else.
    if (
      entry?.name === name &&
      (yield* isOwnFolder(path.join(sharedSkills, skillFolderName(name))))
    ) {
      return entry;
    }
    return yield* new SkillInstallError({
      message: `${name} was not installed with the skills CLI, so it can't be changed here.`,
    });
  });

  const update = Effect.fn("SkillsCatalog.update")(function* ({ name }: ManagedSkillInput) {
    const { source, skillName } = yield* managedSkill(name);
    const folders = yield* managedCopies(name);
    yield* checkRepository({ source, skillId: skillName });
    yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const run = yield* Effect.exit(
          // Not the CLI's own update, which also replaces other skills of the same name.
          restore(
            runSkillsCli(
              "update",
              name,
              skillInstallArgs({ source, skillId: skillName }, [], skillFolderName(name)),
            ),
          ),
        );
        const state = yield* inspect(folders);
        if (state === "malware") {
          yield* deleteFolders(name, folders);
          return yield* new SkillInstallError({ message: blockedMessage(name) });
        }
        if (run._tag === "Failure") return yield* Effect.failCause(run.cause);
        if (state !== "clean") {
          return yield* new SkillInstallError({
            message: `Could not check ${name} after the update. Remove it if you don't trust it.`,
          });
        }
      }),
    );
  }, installLock.withPermits(1));

  const remove = Effect.fn("SkillsCatalog.remove")(function* ({ name }: ManagedSkillInput) {
    yield* managedSkill(name);
    yield* deleteFolders(name, yield* managedCopies(name));
  }, installLock.withPermits(1));

  const readCatalogSkill = Effect.fn("SkillsCatalog.readCatalogSkill")(function* (
    input: CatalogSkillReadInput,
  ) {
    const { source, skillId } = input;
    const found = yield* locate(input);
    const skill = found._tag === "Files" ? found.skills[0] : undefined;
    if (skill === undefined) {
      return yield* new SkillReadError({
        message:
          found._tag === "Missing"
            ? `${skillId} is no longer in ${source}.`
            : `Could not read ${skillId} from GitHub.`,
      });
    }
    const { files, instructions } = skill;
    const instructionsName = instructions.split("/").at(-1) ?? instructions;
    const file = input.file ?? instructionsName;
    if (!files.includes(file)) {
      return yield* new SkillReadError({ message: `${skillId} has no file ${file}.` });
    }
    const directory = instructions.slice(0, -instructionsName.length);
    const text = yield* repositories
      .readText(source, `${directory}${file}`)
      .pipe(
        Effect.mapError(
          (cause) => new SkillReadError({ message: `Could not read ${file} from GitHub.`, cause }),
        ),
      );
    return skillContents(files, file, text);
  });

  const readInstalledSkill = Effect.fn("SkillsCatalog.readInstalledSkill")(
    function* (input: InstalledSkillReadInput) {
      const directory = (yield* Ref.get(listedFolders)).get(input.path);
      if (directory === undefined) {
        return yield* new SkillReadError({
          message: "That skill can't be read here. Refresh the list.",
        });
      }
      const file = input.file ?? path.relative(directory, input.path);
      const target = yield* fileSystem.realPath(path.join(directory, file));
      if (!isInside(directory, target)) {
        return yield* new SkillReadError({ message: `${file} is outside the skill's folder.` });
      }
      const text = yield* fileSystem.readFileString(target);
      const entries = yield* listFiles(directory);
      const folders = new Set(
        entries.map((entry) => entry.slice(0, Math.max(0, entry.lastIndexOf("/")))),
      );
      const files = entries.filter(
        (entry) => !folders.has(entry) && !/(?:^|\/)\.git\//.test(entry),
      );
      return skillContents(files, file, text);
    },
    Effect.mapError((cause) =>
      cause._tag === "SkillReadError"
        ? cause
        : new SkillReadError({ message: "Could not read that file.", cause }),
    ),
  );

  const codexHome = path.resolve(homeDirectory, environment.CODEX_HOME?.trim() || ".codex");
  const readUsage = yield* cachedList(
    Clock.currentTimeMillis.pipe(
      Effect.flatMap((now) =>
        Effect.tryPromise({
          try: (signal) =>
            countSkillUses({
              claudeDirectories: [path.join(claudeConfigDirectory, "projects")],
              codexDirectories: [
                path.join(codexHome, "sessions"),
                path.join(codexHome, "archived_sessions"),
              ],
              since: DateTime.formatIso(DateTime.makeUnsafe(now - USAGE_DAYS * 24 * 60 * 60_000)),
              signal,
            }),
          catch: (cause) => new SkillReadError({ message: "Could not read the chat logs.", cause }),
        }),
      ),
    ),
  );
  const usage = readUsage.pipe(
    Effect.map((skills) => ({ days: USAGE_DAYS, skills })),
    Effect.mapError(
      (cause) => new SkillReadError({ message: "Could not count how often skills run.", cause }),
    ),
  );

  return SkillsCatalog.of({
    browse,
    listInstalled,
    install,
    update,
    remove,
    readCatalogSkill,
    readInstalledSkill,
    usage,
  });
});

export const layerWithRunner = Layer.effect(SkillsCatalog, make);

export const layer = layerWithRunner.pipe(Layer.provide(ProcessRunner.layer));
