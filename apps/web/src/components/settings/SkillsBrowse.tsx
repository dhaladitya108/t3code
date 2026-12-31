import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  type CatalogSkill,
  SKILLS_BROWSE_QUERY_MIN_LENGTH,
  type SkillsBrowseView,
} from "@t3tools/contracts/skillsCatalog";
import {
  catalogSkillInstallInput,
  isCatalogSkillInstalled,
  SKILL_CATEGORIES,
  type SkillCategory,
  skillCategory,
} from "@t3tools/client-runtime/skillsCatalog";
import { type Msg, msg, T, useGT, useMessages, Var } from "gt-react";
import { BadgeCheckIcon } from "lucide-react";
import { type ReactNode, useState } from "react";

import { useDeadlinePassed } from "../../hooks/useDeadline";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";
import { ToggleGroup, ToggleGroupItem } from "../ui/toggle-group";
import { SettingsSection } from "./settingsLayout";
import { SkillConfirmDialog } from "./SkillConfirmDialog";
import { SkillDetailDialog } from "./SkillDetailDialog";
import { NoSkills, SkillRow, SkillsQueryNotice, SkillsToolbar } from "./SkillRows";

const SEARCH_DEBOUNCE_MS = 300;
const COMPACT_NUMBER = new Intl.NumberFormat(undefined, { notation: "compact" });
const ALL_CATEGORIES = "all";
const CATEGORY_OPTIONS = [ALL_CATEGORIES, ...SKILL_CATEGORIES] as const;

const CATEGORY_LABELS: Readonly<Record<SkillCategory, string | Msg>> = {
  design: msg("Design"),
  coding: msg("Coding"),
  review: msg({ context: "category of skills that check work" })`Review`,
  browser: msg("Browser"),
  data: msg("Data"),
  media: msg("Media"),
  research: msg("Research"),
  writing: msg("Writing"),
};

/** Held above the tabs, so a look at My Skills doesn't lose the search. */
export interface SkillsBrowseState {
  readonly view: SkillsBrowseView;
  readonly category: SkillCategory | typeof ALL_CATEGORIES;
  readonly text: string;
  readonly submitted: string;
  readonly typedAt: number | null;
}

export const INITIAL_SKILLS_BROWSE_STATE: SkillsBrowseState = {
  view: "trending",
  category: ALL_CATEGORIES,
  text: "",
  submitted: "",
  typedAt: null,
};

export function SkillsBrowse({
  environmentId,
  tabs,
  state,
  onStateChange,
  installedNames,
  onInstalled,
}: {
  readonly environmentId: EnvironmentId;
  readonly tabs: ReactNode;
  readonly state: SkillsBrowseState;
  readonly onStateChange: (change: Partial<SkillsBrowseState>) => void;
  readonly installedNames: ReadonlySet<string>;
  readonly onInstalled: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { view, category } = state;
  const typingSettled = useDeadlinePassed(
    state.typedAt === null ? null : state.typedAt + SEARCH_DEBOUNCE_MS,
  );
  const typed = state.text.trim();
  const settled = typingSettled ? typed : state.submitted;
  const query = settled.length < SKILLS_BROWSE_QUERY_MIN_LENGTH ? "" : settled;
  const canInstall = useAtomValue(serverEnvironment.installSkill.permissionAtom(environmentId));
  const installSkill = useAtomCommand(serverEnvironment.installSkill, { reportFailure: false });
  const [reading, setReading] = useState<CatalogSkill | null>(null);
  const [installing, setInstalling] = useState<CatalogSkill | null>(null);
  const result = useEnvironmentQuery(
    serverEnvironment.browseSkills({ environmentId, input: { view, query } }),
  );
  const skills =
    result.data?.skills.filter(
      (skill) => category === ALL_CATEGORIES || skillCategory(skill) === category,
    ) ?? null;
  const installButton = (skill: CatalogSkill) => {
    const installed = isCatalogSkillInstalled(skill, installedNames);
    const { name } = skill;
    if (!installed && (!canInstall || catalogSkillInstallInput(skill) === null)) return null;
    return (
      <Button
        size="sm"
        variant="outline"
        disabled={installed}
        aria-label={installed ? gt`${{ name }} is installed` : gt`Install ${{ name }}`}
        onClick={() => {
          setReading(null);
          setInstalling(skill);
        }}
      >
        {installed ? gt`Installed` : gt`Install`}
      </Button>
    );
  };
  return (
    <SettingsSection
      id="skills"
      title={gt`Skills`}
      headerAction={tabs}
      description={view === "top" && query === "" ? <BestSkillsCredit /> : <SkillsShNote />}
    >
      <SkillsToolbar
        label={gt`Search skills.sh`}
        value={state.text}
        onChange={(text) => onStateChange({ text, submitted: settled, typedAt: Date.now() })}
      >
        {query === "" ? (
          <ToggleGroup
            aria-label={gt`Sort skills`}
            value={[view]}
            onValueChange={([next]) => {
              if (next === "trending" || next === "popular" || next === "top")
                onStateChange({ view: next });
            }}
          >
            <ToggleGroupItem value="trending">
              <T>Trending</T>
            </ToggleGroupItem>
            <ToggleGroupItem value="popular">
              <T>Popular</T>
            </ToggleGroupItem>
            <ToggleGroupItem value="top">
              <T>Top picks</T>
            </ToggleGroupItem>
          </ToggleGroup>
        ) : null}
        <ToggleGroup
          aria-label={gt`Categories`}
          className="flex-wrap"
          value={[category]}
          onValueChange={([next]) => {
            const chosen = CATEGORY_OPTIONS.find((option) => option === next);
            if (chosen !== undefined) onStateChange({ category: chosen });
          }}
        >
          {CATEGORY_OPTIONS.map((option) => (
            <ToggleGroupItem key={option} value={option}>
              {option === ALL_CATEGORIES
                ? gt({ context: "every category" })`All`
                : m(CATEGORY_LABELS[option])}
            </ToggleGroupItem>
          ))}
        </ToggleGroup>
        {typed !== "" && typed.length < SKILLS_BROWSE_QUERY_MIN_LENGTH ? (
          <p role="status" className="w-full text-xs text-muted-foreground">
            <T>Type at least 2 letters to search.</T>
          </p>
        ) : null}
      </SkillsToolbar>
      <SkillsQueryNotice
        result={result}
        loading={<T>Loading skills… The first time can take up to a minute.</T>}
      />
      {skills?.length === 0 ? <NoSkills /> : null}
      {skills?.map((skill) => (
        <CatalogSkillRow key={skill.id} skill={skill} onOpen={() => setReading(skill)}>
          {installButton(skill)}
        </CatalogSkillRow>
      ))}
      {reading ? (
        <CatalogSkillDialog
          key={reading.id}
          environmentId={environmentId}
          skill={reading}
          onClose={() => setReading(null)}
        >
          {installButton(reading)}
        </CatalogSkillDialog>
      ) : null}
      {installing ? (
        <SkillConfirmDialog
          title={
            <T>
              Install <Var>{installing.name}</Var>?
            </T>
          }
          description={
            <>
              {installing.trusted ? null : <UnknownPublisher skill={installing} />}
              <p>
                <T>
                  This skill comes from <Var>{installing.source}</Var> on GitHub. Your agents will
                  follow its instructions in every project, and can run any scripts it includes. T3
                  Code only checks it for known malware.
                </T>
              </p>
            </>
          }
          action={gt`Install`}
          extra={
            <Button
              variant="ghost"
              onClick={() => {
                setReading(installing);
                setInstalling(null);
              }}
            >
              <T>Read it first</T>
            </Button>
          }
          onConfirm={() => {
            const input = catalogSkillInstallInput(installing);
            if (input === null)
              throw new Error("Only skills with an install address get a button.");
            return installSkill({ environmentId, input });
          }}
          onDone={() => {
            toastManager.add({
              type: "success",
              title: gt`Installed ${{ name: installing.name }}`,
            });
            onInstalled();
          }}
          onClose={() => setInstalling(null)}
        />
      ) : null}
    </SettingsSection>
  );
}

function SkillsShNote() {
  return (
    <T>
      Skills listed on skills.sh. Anyone can publish there, so read a skill before you install it.
    </T>
  );
}

function BestSkillsCredit() {
  return (
    <T>
      Data from{" "}
      <a
        className="underline underline-offset-2"
        href="https://github.com/LinklyAI/best-skills"
        target="_blank"
        rel="noreferrer"
      >
        Best Skills by Linkly AI
      </a>
      , limited here to skills you can install, under{" "}
      <a
        className="underline underline-offset-2"
        href="https://creativecommons.org/licenses/by/4.0/"
        target="_blank"
        rel="noreferrer"
      >
        CC BY 4.0
      </a>
      .
    </T>
  );
}

function UnknownPublisher({ skill }: { readonly skill: CatalogSkill }) {
  return (
    <p className="rounded-lg bg-warning/8 px-3 py-2 text-warning-foreground dark:bg-warning/16">
      <T>
        <Var>{skill.source.split("/")[0]}</Var> is not on the list of known publishers. Fake skills
        on skills.sh have stolen passwords, so read this one before you install it.
      </T>
    </p>
  );
}

function CatalogSkillRow({
  skill,
  onOpen,
  children,
}: {
  readonly skill: CatalogSkill;
  readonly onOpen: () => void;
  readonly children: ReactNode;
}) {
  const gt = useGT();
  const { name, rank } = skill;
  const installs = skill.installs === undefined ? undefined : COMPACT_NUMBER.format(skill.installs);
  const weekly =
    skill.weeklyInstalls === undefined ? undefined : COMPACT_NUMBER.format(skill.weeklyInstalls);
  return (
    <SkillRow
      name={rank === undefined ? name : `${rank}. ${name}`}
      leading={<PublisherAvatar source={skill.source} />}
      badge={
        <>
          {skill.official ? (
            <BadgeCheckIcon className="size-3.5 shrink-0 text-info" aria-label={gt`Official`} />
          ) : null}
          {skill.trusted ? null : (
            <Badge variant="warning" className="shrink-0">
              <T>Unknown publisher</T>
            </Badge>
          )}
        </>
      }
      detail={
        <>
          <span dir="ltr">{skill.source}</span>
          {skill.description === undefined ? null : (
            <>
              {" · "}
              <bdi>{skill.description}</bdi>
            </>
          )}
        </>
      }
      onOpen={onOpen}
    >
      <span className="text-end text-xs text-muted-foreground tabular-nums">
        {installs === undefined ? null : (
          <span className="block">{gt`${{ installs }} installs`}</span>
        )}
        {weekly === undefined ? null : (
          <span className="block">{gt`${{ installs: weekly }} this week`}</span>
        )}
      </span>
      {children}
    </SkillRow>
  );
}

function PublisherAvatar({ source }: { readonly source: string }) {
  const owner = source.split("/")[0] ?? "";
  const [failed, setFailed] = useState(false);
  return (
    <span
      aria-hidden
      className="relative flex size-8 shrink-0 items-center justify-center overflow-hidden rounded-md border border-border/60 bg-muted text-xs font-semibold text-muted-foreground"
    >
      {owner.charAt(0).toUpperCase()}
      {failed ? null : (
        <img
          src={`https://github.com/${encodeURIComponent(owner)}.png?size=64`}
          alt=""
          loading="lazy"
          referrerPolicy="no-referrer"
          className="absolute inset-0 size-full object-cover"
          onError={() => setFailed(true)}
        />
      )}
    </span>
  );
}

function CatalogSkillDialog({
  environmentId,
  skill,
  onClose,
  children,
}: {
  readonly environmentId: EnvironmentId;
  readonly skill: CatalogSkill;
  readonly onClose: () => void;
  readonly children: ReactNode;
}) {
  const [file, setFile] = useState<string | null>(null);
  const input = catalogSkillInstallInput(skill);
  const contents = useEnvironmentQuery(
    input === null
      ? null
      : serverEnvironment.catalogSkillContents({
          environmentId,
          input: file === null ? input : { ...input, file },
        }),
  );
  return (
    <SkillDetailDialog
      title={skill.name}
      description={
        <>
          <p dir="ltr">{skill.source}</p>
          {skill.description === undefined ? null : <p dir="auto">{skill.description}</p>}
        </>
      }
      notice={skill.trusted ? null : <UnknownPublisher skill={skill} />}
      contents={contents}
      onFileChange={setFile}
      onClose={onClose}
    >
      <Button
        size="sm"
        variant="ghost"
        render={<a href={skill.url} target="_blank" rel="noreferrer" />}
      >
        <T>Open on skills.sh</T>
      </Button>
      {children}
    </SkillDetailDialog>
  );
}
