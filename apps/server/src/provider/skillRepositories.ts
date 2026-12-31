import { githubSkillSourceUrl } from "@t3tools/contracts/skillsCatalog";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import { parse as parseYaml } from "yaml";

import * as ProcessRunner from "../processRunner.ts";
import { quoteColonPlainScalars } from "./Drivers/skillFrontmatter.ts";

const MAX_AGE_MS = 6 * 60 * 60_000;
const RETRY_AFTER_MS = 10 * 60_000;
const CLONE_TIMEOUT = "90 seconds";
const FILE_TIMEOUT = "15 seconds";
// A slow repo finishes in the background and counts the next time.
const DESCRIPTION_MAX_LENGTH = 300;
const DESCRIPTION_WAIT = "6 seconds";
const LIST_WAIT = "20 seconds";
const GIT_ENV = {
  // The user's git settings could ask for a password or send this elsewhere.
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_TERMINAL_PROMPT: "0",
  GIT_ASKPASS: "",
  SSH_ASKPASS: "",
  LC_ALL: "C",
};

/** The folder the skills CLI gives a skill, by its own naming rules. */
export function skillFolderName(skillId: string): string {
  return skillId
    .toLowerCase()
    .replace(/[^a-z0-9._]+/g, "-")
    .replace(/^[.-]+|[.-]+$/g, "")
    .slice(0, 255);
}

/** How the skills CLI compares names that are not the same. */
const cliName = (name: string) => name.toLowerCase().replace(/[\s_]+/g, "-");
/** Wider than the CLI's rule, to look at everything it could possibly take. */
const looseName = (name: string) => name.toLowerCase().replace(/[^a-z0-9]+/g, "");

interface SkillAddress {
  readonly source: string;
  readonly skillId: string;
}

interface RepositorySkill {
  readonly folder: string;
  /** Its SKILL.md, from the top of the repo. */
  readonly instructions: string;
  /** Every file, from the skill's own folder. */
  readonly files: ReadonlyArray<string>;
}

interface SkillDetails {
  /** Empty when the file has none. */
  readonly name: string;
  readonly description: string | undefined;
}

type RepositoryFiles =
  | { readonly _tag: "Files"; readonly skills: ReadonlyArray<RepositorySkill> }
  /** Deleted or made private. */
  | { readonly _tag: "Missing" }
  /** The check itself failed, which says nothing about the skills. */
  | { readonly _tag: "Unknown" };

interface Repository {
  readonly startedAtMs: number;
  readonly files: Fiber.Fiber<RepositoryFiles>;
  /** By path of the SKILL.md. Null when it could not be read. */
  readonly details: Map<string, Fiber.Fiber<SkillDetails | null>>;
}

/** Groups a repo's files by the skill folder they are in. */
function repositorySkills(paths: ReadonlyArray<string>): RepositorySkill[] {
  const skills = new Map<string, { instructions: string; files: string[] }>();
  for (const path of paths) {
    const match = /^(?:(.*)\/)?skill\.md$/i.exec(path);
    if (match) skills.set(match[1] ?? "", { instructions: path, files: [] });
  }
  for (const path of paths) {
    const parts = path.split("/");
    for (let depth = parts.length - 1; depth >= 0; depth -= 1) {
      skills.get(parts.slice(0, depth).join("/"))?.files.push(parts.slice(depth).join("/"));
    }
  }
  return [...skills].map(([directory, skill]) => ({
    ...skill,
    folder: skillFolderName(directory.split("/").at(-1) ?? ""),
  }));
}

function parseDetails(text: string): SkillDetails {
  const frontmatter = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1] ?? "";
  let fields: unknown;
  for (const source of [frontmatter, quoteColonPlainScalars(frontmatter)]) {
    try {
      fields = parseYaml(source);
      break;
    } catch {
      // Many published skills have text here that strict YAML rejects.
    }
  }
  const field = (name: string) => {
    const value =
      typeof fields === "object" && fields !== null
        ? (fields as Record<string, unknown>)[name]
        : new RegExp(`^${name}:[ \\t]*["']?(.+?)["']?[ \\t]*\\r?$`, "m").exec(frontmatter)?.[1];
    return typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
  };
  return {
    name: field("name"),
    description: field("description").slice(0, DESCRIPTION_MAX_LENGTH).trim() || undefined,
  };
}

/** Tells which skills are still in their GitHub repos. Git needs no login and has no hourly limit. */
export const makeSkillRepositories = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const httpClient = yield* HttpClient.HttpClient;
  const processRunner = yield* ProcessRunner.ProcessRunner;
  const scope = yield* Effect.scope;
  const cloneSlots = yield* Semaphore.make(8);
  const fileSlots = yield* Semaphore.make(24);
  const repositories = new Map<string, Repository>();

  /** Gets the file list without any file contents. */
  const readFiles = Effect.fn("SkillRepositories.readFiles")(
    function* (source: string) {
      const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-skill-repo-" });
      const clone = yield* processRunner.run({
        command: "git",
        args: [
          "clone",
          "--quiet",
          "--bare",
          "--depth=1",
          "--filter=blob:none",
          `${githubSkillSourceUrl(source)}.git`,
          directory,
        ],
        env: GIT_ENV,
        timeout: CLONE_TIMEOUT,
        outputMode: "truncate",
      });
      if (clone.code !== 0) {
        // GitHub asks for a login when a public repo does not exist.
        return /could not read Username|repository .* not found/i.test(clone.stderr)
          ? ({ _tag: "Missing" } as const)
          : ({ _tag: "Unknown" } as const);
      }
      const tree = yield* processRunner.run({
        command: "git",
        args: ["ls-tree", "-r", "-z", "--name-only", "HEAD"],
        cwd: directory,
        env: GIT_ENV,
        timeout: CLONE_TIMEOUT,
        maxOutputBytes: 64 * 1024 * 1024,
      });
      if (tree.code !== 0) return { _tag: "Unknown" } as const;
      return { _tag: "Files", skills: repositorySkills(tree.stdout.split("\0")) } as const;
    },
    Effect.scoped,
    cloneSlots.withPermits(1),
    Effect.orElseSucceed(() => ({ _tag: "Unknown" }) as const),
  );

  /** `path` starts at the top of the repo. */
  const readText = (source: string, path: string) =>
    httpClient
      .execute(
        HttpClientRequest.get(
          `https://raw.githubusercontent.com/${source}/HEAD/${path.split("/").map(encodeURIComponent).join("/")}`,
        ),
      )
      .pipe(
        Effect.flatMap(HttpClientResponse.filterStatusOk),
        Effect.flatMap((response) => response.text),
        Effect.timeout(FILE_TIMEOUT),
        fileSlots.withPermits(1),
      );

  const detailsOf = Effect.fnUntraced(function* (
    source: string,
    repository: Repository,
    { instructions }: RepositorySkill,
  ) {
    let details = repository.details.get(instructions);
    const failed = details?.pollUnsafe();
    if (details === undefined || failed?._tag === "Failure" || (failed && failed.value === null)) {
      details = yield* readText(source, instructions).pipe(
        Effect.map(parseDetails),
        Effect.orElseSucceed(() => null),
        Effect.forkIn(scope),
      );
      repository.details.set(instructions, details);
    }
    return yield* Fiber.join(details);
  });

  const repositoryFor = Effect.fnUntraced(function* (source: string) {
    const now = yield* Clock.currentTimeMillis;
    const held = repositories.get(source);
    if (held) {
      const result = held.files.pollUnsafe();
      const failed =
        result?._tag === "Failure" ||
        (result?._tag === "Success" && result.value._tag === "Unknown");
      if (now - held.startedAtMs < (failed ? RETRY_AFTER_MS : MAX_AGE_MS)) return held;
    }
    const repository: Repository = {
      startedAtMs: now,
      files: yield* readFiles(source).pipe(Effect.forkIn(scope)),
      details: new Map(),
    };
    repositories.set(source, repository);
    return repository;
  });

  /**
   * The skill, by the skills CLI's own rules: the name in SKILL.md, exact before loose. `similar`
   * holds everything that could pass for it. `Unknown` when a SKILL.md could not be read.
   */
  const locate = Effect.fn("SkillRepositories.locate")(function* ({
    source,
    skillId,
  }: SkillAddress) {
    const repository = yield* repositoryFor(source);
    const files = yield* Fiber.join(repository.files);
    if (files._tag !== "Files") return files;
    const details = yield* Effect.forEach(
      files.skills,
      (skill) => detailsOf(source, repository, skill),
      { concurrency: "unbounded" },
    );
    if (details.includes(null)) return { _tag: "Unknown" } as const;
    const nameOf = (index: number) => details[index]?.name || files.skills[index]?.folder || "";
    const matching = (same: (name: string) => boolean) =>
      files.skills
        .filter((_, index) => same(nameOf(index)))
        // Repos often keep copies for each agent. The CLI looks in skills/ first.
        .toSorted(
          (left, right) =>
            Number(right.instructions.startsWith("skills/")) -
              Number(left.instructions.startsWith("skills/")) ||
            left.instructions.length - right.instructions.length,
        );
    const exact = matching((name) => name.toLowerCase() === skillId.toLowerCase());
    const skills =
      exact.length > 0 ? exact : matching((name) => cliName(name) === cliName(skillId));
    if (skills.length === 0) return { _tag: "Missing" } as const;
    const similar = files.skills.filter(
      ({ folder }, index) =>
        looseName(folder) === looseName(skillId) || looseName(nameOf(index)) === looseName(skillId),
    );
    return { _tag: "Files", skills, similar } as const;
  });

  /** False only when the skill is surely gone. */
  const mayExist = Effect.fnUntraced(function* (address: SkillAddress) {
    const repository = yield* repositoryFor(address.source);
    const files = yield* Fiber.join(repository.files);
    const wanted = skillFolderName(address.skillId);
    if (files._tag === "Files" && files.skills.some(({ folder }) => folder === wanted)) return true;
    return (yield* locate(address))._tag !== "Missing";
  });

  const describe = Effect.fnUntraced(function* ({ source, skillId }: SkillAddress) {
    const repository = repositories.get(source);
    const files = repository?.files.pollUnsafe();
    if (!repository || files?._tag !== "Success" || files.value._tag !== "Files") return undefined;
    const wanted = skillFolderName(skillId);
    const inFolder = files.value.skills.find(({ folder }) => folder === wanted);
    if (inFolder) return (yield* detailsOf(source, repository, inFolder))?.description;
    for (const details of repository.details.values()) {
      const read = details.pollUnsafe();
      if (read?._tag === "Success" && read.value && skillFolderName(read.value.name) === wanted) {
        return read.value.description;
      }
    }
    return undefined;
  });

  /** Fills in what each skill says it does, for the repos already checked. */
  const withDescriptions = <
    A extends { readonly id: string; readonly source: string; readonly description?: string },
  >(
    skills: ReadonlyArray<A>,
  ) =>
    Effect.forEach(
      skills,
      (skill) =>
        skill.description !== undefined
          ? Effect.succeed(skill)
          : describe({
              source: skill.source,
              skillId: skill.id.slice(skill.source.length + 1),
            }).pipe(
              Effect.timeoutOption(DESCRIPTION_WAIT),
              Effect.map((found) => {
                const description = Option.getOrUndefined(found);
                return description === undefined ? skill : { ...skill, description };
              }),
            ),
      { concurrency: "unbounded" },
    );

  /** Drops the skills that are gone. Those not settled in time stay. */
  const keepExisting = Effect.fn("SkillRepositories.keepExisting")(function* <A>(
    skills: ReadonlyArray<A>,
    addressOf: (skill: A) => SkillAddress,
  ) {
    const deadline = yield* Effect.sleep(LIST_WAIT).pipe(Effect.forkChild);
    const kept = yield* Effect.forEach(
      skills,
      (skill) =>
        mayExist(addressOf(skill)).pipe(
          Effect.raceFirst(Fiber.join(deadline).pipe(Effect.as(true))),
        ),
      { concurrency: "unbounded" },
    );
    yield* Fiber.interrupt(deadline);
    return skills.filter((_, index) => kept[index]);
  });

  /** Like `keepExisting`, but only with what is already known, for lists that change per keystroke. */
  const keepKnown = <A>(skills: ReadonlyArray<A>, addressOf: (skill: A) => SkillAddress) =>
    Effect.forEach(
      skills,
      (skill) => {
        const address = addressOf(skill);
        const files = repositories.get(address.source)?.files.pollUnsafe();
        return files === undefined
          ? Effect.succeed(true)
          : mayExist(address).pipe(
              Effect.timeoutOption("2 seconds"),
              Effect.map(Option.getOrElse(() => true)),
            );
      },
      { concurrency: "unbounded" },
    ).pipe(Effect.map((kept) => skills.filter((_, index) => kept[index])));

  return { keepExisting, keepKnown, locate, mayExist, readText, withDescriptions };
});
