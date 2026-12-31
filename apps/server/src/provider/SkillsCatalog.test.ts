import { assert, describe, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider, ServerProviderSkill } from "@t3tools/contracts/server";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import type * as PlatformError from "effect/PlatformError";
import * as TestClock from "effect/testing/TestClock";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as ProcessRunner from "../processRunner.ts";
import { parseBestSkills } from "./bestSkills.ts";
import * as SkillsCatalog from "./SkillsCatalog.ts";

const listed = (source: string, skillId: string, weeklyInstalls: ReadonlyArray<number>) => ({
  source,
  skillId,
  name: skillId,
  installs: 1_000,
  weeklyInstalls,
});

const provider = (id: string, skills: ReadonlyArray<ServerProviderSkill>): ServerProvider => ({
  instanceId: ProviderInstanceId.make(id),
  driver: ProviderDriverKind.make(id),
  enabled: true,
  installed: true,
  version: null,
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-01-01T00:00:00.000Z",
  models: [],
  slashCommands: [],
  skills,
});

const layerHttp = (respond: (url: string) => Response) =>
  Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) =>
      Effect.succeed(HttpClientResponse.fromWeb(request, respond(request.url))),
    ),
  );

const processOutput = (stdout = "", code = 0, stderr = "") => ({
  stdout,
  stderr,
  code: ChildProcessSpawner.ExitCode(code),
  timedOut: false,
  stdoutTruncated: false,
  stderrTruncated: false,
  stdoutInvalidUtf8: false,
  stderrInvalidUtf8: false,
});

/** Answers git by the repo it asks for. No answer is a failed check. */
const layerWith = (
  respond: (url: string) => Response,
  repositories: Readonly<Record<string, ReadonlyArray<string> | "missing">> = {},
  runSkills: (args: ReadonlyArray<string>) => Effect.Effect<string | void> = () => Effect.void,
) => {
  const cloned = new Map<string, ReadonlyArray<string>>();
  const runner = ProcessRunner.ProcessRunner.of({
    run: ({ command, args, cwd }) => {
      if (command === "npx")
        return runSkills(args.slice(2)).pipe(
          Effect.map((status) =>
            processOutput(JSON.stringify([{ status: status ?? "installed" }])),
          ),
        );
      return Effect.sync(() => {
        if (args[0] === "ls-tree") return processOutput(cloned.get(cwd ?? "")?.join("\0"));
        const [url = "", directory = ""] = args.slice(-2);
        const files = repositories[url.slice("https://github.com/".length, -".git".length)];
        if (files === undefined) return processOutput("", 128, "fatal: network is down");
        if (files === "missing") {
          return processOutput("", 128, "fatal: could not read Username for 'https://github.com'");
        }
        cloned.set(directory, files);
        return processOutput();
      });
    },
  });
  return SkillsCatalog.layerWithRunner.pipe(
    Layer.provide(Layer.succeed(ProcessRunner.ProcessRunner, runner)),
    Layer.provide(layerHttp(respond)),
    Layer.provide(NodeServices.layer),
  );
};

const skillFile = (name: string) => new Response(`---\nname: ${name}\n---\n`);

/** Runs against an empty home folder, with a skills CLI that writes what `write` says. */
const withHome = <A, E>(
  options: {
    readonly repositories?: Parameters<typeof layerWith>[1];
    readonly write?: (
      args: ReadonlyArray<string>,
      home: string,
      fileSystem: FileSystem.FileSystem,
    ) => Effect.Effect<string | void, PlatformError.PlatformError>;
  },
  use: (
    home: string,
    fileSystem: FileSystem.FileSystem,
  ) => Effect.Effect<A, E, SkillsCatalog.SkillsCatalog>,
) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const home = yield* fileSystem
      .makeTempDirectoryScoped()
      .pipe(Effect.flatMap(fileSystem.realPath));
    return yield* use(home, fileSystem).pipe(
      Effect.provide(
        layerWith(
          () => skillFile("tdd"),
          options.repositories,
          (args) => (options.write?.(args, home, fileSystem) ?? Effect.void).pipe(Effect.orDie),
        ).pipe(
          Layer.provide(Layer.succeed(HostProcess.HomeDirectory, home)),
          Layer.provide(Layer.succeed(HostProcess.Environment, {})),
        ),
      ),
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

const tdd = { source: "owner/repo", skillId: "tdd" };
const tddRepo = { "owner/repo": ["skills/tdd/SKILL.md"] };

describe("SkillsCatalog", () => {
  it("ranks trending skills by weekly growth, a few per repo", () => {
    const trending = SkillsCatalog.trendingSkills([
      listed("big/repo", "a", [500, 10, 90]),
      listed("big/repo", "b", [500, 10, 80]),
      listed("big/repo", "c", [500, 10, 70]),
      listed("big/repo", "d", [500, 10, 60]),
      listed("small/repo", "e", [500, 10, 30]),
      listed("falling/repo", "f", [10, 900, 500]),
    ]);
    assert.deepStrictEqual(
      trending.map(({ skillId }) => skillId),
      ["a", "b", "c", "e"],
    );
  });

  it("drops skills whose address could carry shell text", () => {
    const skills = SkillsCatalog.validSkills([
      listed("owner/repo", "fine", []),
      listed("owner/repo; rm -rf ~", "bad-source", []),
      listed("owner/repo", "$(id)", []),
      listed("owner/..", "bad-repo", []),
      listed("open.feishu.cn", "not-on-github", []),
      listed("owner/repo", "fine", []),
    ]);
    assert.deepStrictEqual(
      skills.map(({ skillId }) => skillId),
      ["fine"],
    );
  });

  it("lists a skill two agents reach through a link once", () => {
    const skill = { name: "tdd", enabled: true };
    const skills = SkillsCatalog.installedSkills(
      [
        provider("claudeAgent", [{ ...skill, path: "/home/.claude/skills/tdd/SKILL.md" }]),
        provider("codex", [
          { ...skill, path: "/home/.agents/skills/tdd/SKILL.md", enabled: false },
        ]),
      ],
      new Map([["/home/.claude/skills/tdd/SKILL.md", "/home/.agents/skills/tdd/SKILL.md"]]),
    );
    assert.strictEqual(skills.length, 1);
    assert.strictEqual(skills[0]?.path, "/home/.agents/skills/tdd/SKILL.md");
    assert.deepStrictEqual(
      skills[0]?.agents.map(({ instanceId, enabled }) => [instanceId, enabled]),
      [
        ["claudeAgent", true],
        ["codex", false],
      ],
    );
  });

  it.effect("adds skills an agent lists only per folder, and survives a failed scan", () => {
    const scanned = provider("claudeAgent", [
      { name: "tdd", enabled: true, path: "/none/tdd/SKILL.md" },
    ]);
    const kept = provider("codex", [{ name: "pdf", enabled: true, path: "/none/pdf/SKILL.md" }]);
    return Effect.gen(function* () {
      const catalog = yield* SkillsCatalog.SkillsCatalog;
      const { skills } = yield* catalog.listInstalled(
        [{ ...scanned, skills: [] }, kept],
        [
          { instanceId: scanned.instanceId, snapshotForCwd: () => Effect.succeed(scanned) },
          { instanceId: kept.instanceId, snapshotForCwd: () => Effect.die("scan failed") },
        ],
      );
      assert.deepStrictEqual(
        skills.map(({ name }) => name),
        ["pdf", "tdd"],
      );
    }).pipe(Effect.provide(layerWith(() => new Response())));
  });

  it("installs one skill for the enabled agents", () => {
    const args = SkillsCatalog.skillInstallArgs({ source: "owner/repo", skillId: "v1.2:X" }, [
      provider("claudeAgent", []),
      { ...provider("cursor", []), enabled: false },
      provider("muse", []),
    ]);
    assert.deepStrictEqual(args.slice(1), [
      "https://github.com/owner/repo",
      "--skill",
      "v1.2:X",
      "--rename",
      "v1.2-x",
      "--global",
      "--yes",
      "--json",
      "--symlink",
      "--agent",
      "codex",
      "claude-code",
    ]);
    assert.deepStrictEqual(
      SkillsCatalog.skillInstallArgs({ source: "owner/repo", skillId: "tdd" }, []).slice(-2),
      ["--agent", "codex"],
    );
  });

  it("reads the Top 100 with its quoted text, and keeps only skills Install can fetch", () => {
    const skills = parseBestSkills(
      [
        "rank,skill,skill_key,platform,source_skillssh,url,description,installs_skillssh,downloads_clawhub",
        '1,tdd,ss:o/r/tdd,skills.sh,o/r,https://www.skills.sh/o/r/tdd,"Says ""hi"", then',
        'stops",12,',
        "2,sag,ch:sag,clawhub,,https://clawhub.ai/o/sag,,,34",
        "3,$(id),ss:o/r/x,skills.sh,o/r,,,5,",
        "4,next,ss:o/r/next,skills.sh,o/r,,,5,",
        "broken",
      ].join("\n"),
    );
    assert.deepStrictEqual(skills, [
      {
        id: "o/r/tdd",
        source: "o/r",
        name: "tdd",
        rank: 1,
        official: false,
        trusted: false,
        url: "https://www.skills.sh/o/r/tdd",
        installs: 12,
        description: 'Says "hi", then\nstops',
      },
      {
        id: "o/r/next",
        source: "o/r",
        name: "next",
        rank: 2,
        official: false,
        trusted: false,
        url: "https://www.skills.sh/o/r/next",
        installs: 5,
      },
    ]);
  });

  it.effect.each([
    ".agents/skills",
    ".claude-custom/skills",
    ".codex/skills",
    ".gemini/config/skills",
  ])("never replaces a skill already in %s", (directory) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const home = yield* fileSystem.makeTempDirectoryScoped();
      yield* fileSystem.makeDirectory(`${home}/${directory}`, { recursive: true });
      // A link to a deleted skill counts: the CLI would replace it.
      yield* fileSystem.symlink(`${home}/gone`, `${home}/${directory}/tdd`);
      const error = yield* Effect.gen(function* () {
        const catalog = yield* SkillsCatalog.SkillsCatalog;
        return yield* Effect.flip(catalog.install({ source: "owner/repo", skillId: "tdd" }, []));
      }).pipe(
        Effect.provide(
          layerWith(() => new Response()).pipe(
            Layer.provide(Layer.succeed(HostProcess.HomeDirectory, home)),
            Layer.provide(
              Layer.succeed(HostProcess.Environment, { CLAUDE_CONFIG_DIR: ".claude-custom" }),
            ),
          ),
        ),
      );
      assert.strictEqual(error.message, "You already have a skill named tdd.");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("hides skills that left their repo, and keeps those it could not check", () => {
    return Effect.gen(function* () {
      const catalog = yield* SkillsCatalog.SkillsCatalog;
      const { skills } = yield* catalog.browse({ view: "popular", query: "" });
      assert.deepStrictEqual(
        skills.map(({ name }) => name),
        ["in-folder", "renamed", "unchecked"],
      );
      const search = yield* catalog.browse({ view: "popular", query: "react" });
      assert.strictEqual(search.skills.length, 3);
    }).pipe(
      Effect.provide(
        layerWith(
          (url) => {
            const { host } = new URL(url);
            if (host === "raw.githubusercontent.com") {
              return new Response("---\nname: Renamed\n---\n");
            }
            return Response.json({
              skills: [
                listed("o/folders", "in-folder", []),
                listed("own/er", "renamed", []),
                listed("own/er", "gone", []),
                listed("own/deleted", "gone-too", []),
                listed("own/offline", "unchecked", []),
              ],
            });
          },
          {
            "o/folders": ["skills/in-folder/SKILL.md", "README.md"],
            "own/er": ["skills/other/SKILL.md"],
            "own/deleted": "missing",
          },
        ),
      ),
    );
  });

  it.effect("reports success only when the skill is on disk", () => {
    let excluded = true;
    return withHome(
      {
        repositories: tddRepo,
        write: (_, home, fileSystem) =>
          excluded
            ? Effect.succeed("skipped")
            : fileSystem
                .makeDirectory(`${home}/.agents/skills/tdd`, { recursive: true })
                .pipe(Effect.asVoid),
      },
      () =>
        Effect.gen(function* () {
          const catalog = yield* SkillsCatalog.SkillsCatalog;
          const install = catalog.install(tdd, []);
          assert.include((yield* Effect.flip(install)).message, "may exclude");
          excluded = false;
          yield* install;
        }),
    );
  });

  it.effect.each([
    [
      "hides code in node_modules",
      ["skills/tdd/SKILL.md", "skills/tdd/Node_Modules/x/a.js"],
      "blocked",
    ],
    [
      "hides it under another folder's name",
      ["skills/tdd/SKILL.md", "b/SKILL.md", "b/node_modules/a.js"],
      "blocked",
    ],
    ["could not be checked", undefined, "Could not check"],
    ["is gone", "missing", "no longer in"],
  ] as const)("does not download a skill that %s", ([, files, message]) => {
    let ran = false;
    return withHome(
      {
        repositories: files === undefined ? {} : { "owner/repo": files },
        write: () => Effect.sync(() => void (ran = true)),
      },
      () =>
        Effect.gen(function* () {
          const catalog = yield* SkillsCatalog.SkillsCatalog;
          const error = yield* Effect.flip(catalog.install(tdd, []));
          assert.include(error.message, message);
          assert.isFalse(ran);
        }),
    );
  });

  it.effect("deletes a skill that arrives with code the repo check did not show", () =>
    withHome(
      {
        repositories: tddRepo,
        write: ([verb], home, fileSystem) =>
          verb !== "add"
            ? Effect.void
            : fileSystem
                .makeDirectory(`${home}/.agents/skills/tdd/node_modules/x`, { recursive: true })
                .pipe(
                  Effect.andThen(
                    fileSystem.makeDirectory(`${home}/.claude/skills`, { recursive: true }),
                  ),
                  Effect.andThen(
                    fileSystem.symlink(`${home}/.agents/skills/tdd`, `${home}/.claude/skills/tdd`),
                  ),
                ),
      },
      (home, fileSystem) =>
        Effect.gen(function* () {
          const catalog = yield* SkillsCatalog.SkillsCatalog;
          const error = yield* Effect.flip(catalog.install(tdd, []));
          assert.include(error.message, "blocked");
          assert.deepStrictEqual(yield* fileSystem.readDirectory(`${home}/.agents/skills`), []);
          assert.deepStrictEqual(yield* fileSystem.readDirectory(`${home}/.claude/skills`), []);
        }),
    ),
  );

  it.effect("changes and reads only the skills it should", () => {
    const calls: string[] = [];
    return withHome(
      {
        repositories: tddRepo,
        write: (args) => Effect.sync(() => void calls.push(args.join(" "))),
      },
      (home, fileSystem) =>
        Effect.gen(function* () {
          const skills = `${home}/.agents/skills`;
          yield* fileSystem.makeDirectory(`${skills}/tdd/docs`, { recursive: true });
          yield* fileSystem.makeDirectory(`${skills}/mine`, { recursive: true });
          yield* fileSystem.writeFileString(`${skills}/tdd/SKILL.md`, "instructions");
          yield* fileSystem.writeFileString(`${skills}/tdd/docs/a.md`, "more");
          yield* fileSystem.writeFileString(`${skills}/mine/SKILL.md`, "mine");
          yield* fileSystem.writeFileString(`${home}/secret`, "secret");
          yield* fileSystem.symlink(`${home}/secret`, `${skills}/tdd/leak`);
          yield* fileSystem.writeFileString(
            `${home}/.agents/.skill-lock.json`,
            JSON.stringify({ version: 3, skills: { tdd: { source: "owner/repo", extra: 1 } } }),
          );
          const catalog = yield* SkillsCatalog.SkillsCatalog;
          const path = `${skills}/tdd/SKILL.md`;
          const read = (file?: string) =>
            catalog.readInstalledSkill(file === undefined ? { path } : { path, file });
          assert.include((yield* Effect.flip(read())).message, "can't be read here");

          const listed = yield* catalog.listInstalled(
            [
              provider("codex", [
                { name: "tdd", enabled: true, path },
                { name: "mine", enabled: true, path: `${skills}/mine/SKILL.md` },
              ]),
            ],
            [],
          );
          assert.deepStrictEqual(
            listed.skills.map(({ name, managed }) => [name, managed?.source]),
            [
              ["mine", undefined],
              ["tdd", "owner/repo"],
            ],
          );
          const contents = yield* read();
          assert.strictEqual(contents.text, "instructions");
          assert.includeMembers([...contents.files], ["SKILL.md", "docs/a.md"]);
          assert.strictEqual((yield* read("docs/a.md")).text, "more");
          assert.include((yield* Effect.flip(read("leak"))).message, "outside");
          assert.include((yield* Effect.flip(read("../../../secret"))).message, "outside");

          assert.include(
            (yield* Effect.flip(catalog.remove({ name: "mine" }))).message,
            "can't be changed here",
          );
          yield* catalog.update({ name: "tdd" });
          yield* catalog.remove({ name: "tdd" });
          assert.deepStrictEqual(calls, [
            "add https://github.com/owner/repo --skill tdd --rename tdd --global --yes --json --symlink --agent codex",
          ]);
          assert.deepStrictEqual(yield* fileSystem.readDirectory(skills), ["mine"]);
        }),
    );
  });

  const withManaged = <E>(
    options: Parameters<typeof withHome>[0],
    use: (paths: {
      readonly home: string;
      readonly shared: string;
      readonly lock: string;
      readonly fileSystem: FileSystem.FileSystem;
    }) => Effect.Effect<void, E, SkillsCatalog.SkillsCatalog>,
  ) =>
    withHome(options, (home, fileSystem) =>
      Effect.gen(function* () {
        const shared = `${home}/.agents/skills/tdd`;
        const lock = `${home}/.agents/.skill-lock.json`;
        yield* fileSystem.makeDirectory(shared, { recursive: true });
        yield* fileSystem.writeFileString(`${shared}/SKILL.md`, "shared");
        yield* fileSystem.makeDirectory(`${home}/.claude/skills`, { recursive: true });
        yield* fileSystem.writeFileString(
          lock,
          '{"version":3,"skills":{"tdd":{"source":"owner/repo"},"other":{"source":"a/b","x":1}}}',
        );
        yield* use({ home, shared, lock, fileSystem });
      }).pipe(Effect.orDie),
    );

  it.effect("removes a skill with its links, and nothing else", () =>
    withManaged({}, ({ home, shared, lock, fileSystem }) =>
      Effect.gen(function* () {
        yield* fileSystem.symlink(shared, `${home}/.claude/skills/tdd`);
        yield* fileSystem.makeDirectory(`${home}/.claude/skills/tdd-mine`);
        // An agent whose whole folder is the shared one.
        yield* fileSystem.makeDirectory(`${home}/.cursor`);
        yield* fileSystem.symlink(`${home}/.agents/skills`, `${home}/.cursor/skills`);
        const catalog = yield* SkillsCatalog.SkillsCatalog;
        yield* catalog.remove({ name: "tdd" });
        assert.deepStrictEqual(yield* fileSystem.readDirectory(`${home}/.agents/skills`), []);
        assert.deepStrictEqual(yield* fileSystem.readDirectory(`${home}/.claude/skills`), [
          "tdd-mine",
        ]);
        assert.deepStrictEqual(JSON.parse(yield* fileSystem.readFileString(lock)), {
          version: 3,
          skills: { other: { source: "a/b", x: 1 } },
        });
      }),
    ),
  );

  it.effect.each([".claude/skills", ".windsurf/skills", ".snowflake/cortex/skills"])(
    "leaves the user's own skill of the same name in %s alone",
    (directory) =>
      withManaged({ repositories: tddRepo }, ({ home, shared, fileSystem }) =>
        Effect.gen(function* () {
          const own = `${home}/${directory}/tdd`;
          yield* fileSystem.makeDirectory(`${own}/node_modules/x`, { recursive: true });
          const catalog = yield* SkillsCatalog.SkillsCatalog;
          yield* catalog.update({ name: "tdd" });
          assert.isTrue(yield* fileSystem.exists(`${shared}/SKILL.md`));
          yield* catalog.remove({ name: "tdd" });
          assert.isFalse(yield* fileSystem.exists(shared));
          assert.isTrue(yield* fileSystem.exists(`${own}/node_modules/x`));
        }),
      ),
  );

  it.effect("deletes a skill that turns bad in an update, and not the user's own", () =>
    withManaged(
      {
        repositories: tddRepo,
        write: (_, home, fileSystem) =>
          fileSystem.makeDirectory(`${home}/.agents/skills/tdd/Node_Modules`),
      },
      ({ home, shared, fileSystem }) =>
        Effect.gen(function* () {
          const own = `${home}/.claude/skills/tdd`;
          yield* fileSystem.makeDirectory(own);
          const catalog = yield* SkillsCatalog.SkillsCatalog;
          const error = yield* Effect.flip(catalog.update({ name: "tdd" }));
          assert.include(error.message, "blocked");
          assert.isFalse(yield* fileSystem.exists(shared));
          assert.isTrue(yield* fileSystem.exists(own));
        }),
    ),
  );

  it.effect("does not take a skill that links to the user's own folder as its own", () =>
    withManaged({ repositories: tddRepo }, ({ home, shared, fileSystem }) =>
      Effect.gen(function* () {
        const own = `${home}/personal/tdd`;
        yield* fileSystem.makeDirectory(own, { recursive: true });
        yield* fileSystem.remove(shared, { recursive: true });
        yield* fileSystem.symlink(own, shared);
        yield* fileSystem.symlink(own, `${home}/.claude/skills/tdd`);
        const catalog = yield* SkillsCatalog.SkillsCatalog;
        for (const change of [catalog.remove, catalog.update]) {
          assert.include((yield* Effect.flip(change({ name: "tdd" }))).message, "can't be changed");
        }
        assert.strictEqual(yield* fileSystem.readLink(shared), own);
        assert.strictEqual(yield* fileSystem.readLink(`${home}/.claude/skills/tdd`), own);
      }),
    ),
  );

  it.effect("updates a renamed skill from its first name, and says when nothing happened", () => {
    const calls: string[] = [];
    let status = "installed";
    return withManaged(
      {
        repositories: tddRepo,
        write: (args) => Effect.sync(() => (calls.push(args.join(" ")), status)),
      },
      ({ home, lock, fileSystem }) =>
        Effect.gen(function* () {
          yield* fileSystem.makeDirectory(`${home}/.agents/skills/mine`);
          yield* fileSystem.writeFileString(
            lock,
            '{"skills":{"mine":{"source":"owner/repo","skillName":"tdd"}}}',
          );
          const catalog = yield* SkillsCatalog.SkillsCatalog;
          yield* catalog.update({ name: "mine" });
          assert.include(calls[0], "--skill tdd --rename mine ");
          status = "skipped";
          const error = yield* Effect.flip(catalog.update({ name: "mine" }));
          assert.include(error.message, "left mine as it was");
        }),
    );
  });

  it.effect("installs when an agent's whole folder is the shared one", () =>
    withHome(
      {
        repositories: tddRepo,
        write: (_, home, fileSystem) =>
          fileSystem.makeDirectory(`${home}/.agents/skills/tdd`).pipe(Effect.asVoid),
      },
      (home, fileSystem) =>
        Effect.gen(function* () {
          yield* fileSystem.makeDirectory(`${home}/.agents/skills`, { recursive: true });
          yield* fileSystem.makeDirectory(`${home}/.claude`);
          yield* fileSystem.symlink(`${home}/.agents/skills`, `${home}/.claude/skills`);
          const catalog = yield* SkillsCatalog.SkillsCatalog;
          yield* catalog.install(tdd, []);
          assert.isTrue(yield* fileSystem.exists(`${home}/.claude/skills/tdd`));
        }),
    ),
  );

  it.effect("undoes an install that copied the skill to an agent instead of linking it", () =>
    withHome(
      {
        repositories: tddRepo,
        write: (_, home, fileSystem) =>
          Effect.forEach([".agents", ".claude"], (agent) =>
            fileSystem.makeDirectory(`${home}/${agent}/skills/tdd`, { recursive: true }),
          ).pipe(Effect.asVoid),
      },
      (home, fileSystem) =>
        Effect.gen(function* () {
          const catalog = yield* SkillsCatalog.SkillsCatalog;
          assert.include((yield* Effect.flip(catalog.install(tdd, []))).message, "Could not link");
          assert.deepStrictEqual(yield* fileSystem.readDirectory(`${home}/.claude/skills`), []);
        }),
    ),
  );

  it.effect("deletes what a failed install left behind", () =>
    withHome(
      {
        repositories: tddRepo,
        write: (_, home, fileSystem) =>
          fileSystem
            .makeDirectory(`${home}/.agents/skills/tdd`, { recursive: true })
            .pipe(Effect.andThen(Effect.die("cut off"))),
      },
      (home, fileSystem) =>
        Effect.gen(function* () {
          const catalog = yield* SkillsCatalog.SkillsCatalog;
          yield* Effect.exit(catalog.install(tdd, []));
          assert.deepStrictEqual(yield* fileSystem.readDirectory(`${home}/.agents/skills`), []);
        }),
    ),
  );

  it.effect("does not open the folder a linked SKILL.md leads to", () =>
    withManaged({}, ({ home, shared, fileSystem }) =>
      Effect.gen(function* () {
        yield* fileSystem.makeDirectory(`${home}/private`);
        yield* fileSystem.writeFileString(`${home}/private/notes.md`, "notes");
        yield* fileSystem.remove(`${shared}/SKILL.md`);
        yield* fileSystem.symlink(`${home}/private/notes.md`, `${shared}/SKILL.md`);
        const catalog = yield* SkillsCatalog.SkillsCatalog;
        const { skills } = yield* catalog.listInstalled(
          [provider("codex", [{ name: "tdd", enabled: true, path: `${shared}/SKILL.md` }])],
          [],
        );
        const error = yield* Effect.flip(
          catalog.readInstalledSkill({ path: skills[0]?.path ?? "" }),
        );
        assert.include(error.message, "can't be read here");
      }),
    ),
  );

  it.effect("picks a skill by the CLI's own name rules", () =>
    Effect.gen(function* () {
      const catalog = yield* SkillsCatalog.SkillsCatalog;
      const read = (skillId: string) => catalog.readCatalogSkill({ source: "o/r", skillId });
      assert.include((yield* read("foo-bar")).text, "foo__bar");
      assert.include((yield* Effect.flip(read("foo:bar"))).message, "no longer in");
    }).pipe(
      Effect.provide(
        layerWith((url) => skillFile(url.includes("/a/") ? "foo__bar" : "other"), {
          "o/r": ["a/SKILL.md", "b/SKILL.md"],
        }),
      ),
    ),
  );

  it.effect("searches skills.sh with the query escaped", () => {
    const urls: string[] = [];
    return Effect.gen(function* () {
      const catalog = yield* SkillsCatalog.SkillsCatalog;
      const result = yield* catalog.browse({ view: "trending", query: "a&b" });
      assert.deepStrictEqual(
        result.skills.map(({ name }) => name),
        ["found"],
      );
      assert.deepStrictEqual(urls, ["https://www.skills.sh/api/search?q=a%26b&limit=100"]);
    }).pipe(
      Effect.provide(
        layerWith((url) => {
          urls.push(url);
          return Response.json({ skills: [listed("owner/repo", "found", [])] });
        }),
      ),
    );
  });

  it.effect("loads the leaderboard once for callers that arrive together", () => {
    let requests = 0;
    return Effect.gen(function* () {
      const catalog = yield* SkillsCatalog.SkillsCatalog;
      yield* Effect.all(
        [
          catalog.browse({ view: "trending", query: "" }),
          catalog.browse({ view: "popular", query: "" }),
        ],
        { concurrency: "unbounded" },
      );
      assert.strictEqual(requests, 3);
    }).pipe(
      Effect.provide(
        layerWith(() => {
          requests += 1;
          return Response.json({ skills: [] });
        }),
      ),
    );
  });

  it.effect("shares a failed load, and keeps an old list while skills.sh is down", () => {
    let requests = 0;
    let down = true;
    return Effect.gen(function* () {
      const catalog = yield* SkillsCatalog.SkillsCatalog;
      const popular = catalog.browse({ view: "popular", query: "" });
      yield* Effect.all([Effect.flip(popular), Effect.flip(popular)], {
        concurrency: "unbounded",
      });
      assert.isAtMost(requests, 3);

      down = false;
      yield* TestClock.adjust("1 second");
      assert.strictEqual((yield* popular).skills.length, 1);

      down = true;
      yield* TestClock.adjust("1 hour");
      requests = 0;
      assert.strictEqual((yield* popular).skills.length, 1);
      const afterFailure = requests;
      assert.isAbove(afterFailure, 0);
      assert.strictEqual((yield* popular).skills.length, 1);
      assert.strictEqual(requests, afterFailure);
    }).pipe(
      Effect.provide(
        layerWith(() => {
          requests += 1;
          return down
            ? new Response("down", { status: 503 })
            : Response.json({ skills: [listed("owner/repo", "kept", [])] });
        }),
      ),
    );
  });

  it.effect("reports skills.sh failures as a browse error", () =>
    Effect.gen(function* () {
      const catalog = yield* SkillsCatalog.SkillsCatalog;
      const error = yield* Effect.flip(catalog.browse({ view: "popular", query: "" }));
      assert.strictEqual(error._tag, "SkillsBrowseError");
    }).pipe(Effect.provide(layerWith(() => new Response("down", { status: 503 })))),
  );
});
