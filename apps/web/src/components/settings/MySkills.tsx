import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { PROVIDER_DISPLAY_NAMES } from "@t3tools/contracts/model";
import type { InstalledSkill, InstalledSkillsResult } from "@t3tools/contracts/skillsCatalog";
import { resolveProviderSkillSourceKind } from "@t3tools/client-runtime/providerSkills";
import { filterInstalledSkills, installedSkillUses } from "@t3tools/client-runtime/skillsCatalog";
import { formatProviderSkillDisplayName } from "@t3tools/shared/inlineSkills";
import { part, plural, T, useGT, Var } from "gt-react";
import { type ReactNode, useState } from "react";

import { cn } from "../../lib/utils";
import { type EnvironmentQueryView, useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { SkillSourceBadge } from "../chat/SkillSourceBadge";
import { Alert, AlertDescription } from "../ui/alert";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";
import { SettingsSection } from "./settingsLayout";
import { SkillConfirmDialog } from "./SkillConfirmDialog";
import { SkillDetailDialog } from "./SkillDetailDialog";
import { NoSkills, SkillRow, SkillsQueryNotice, SkillsToolbar } from "./SkillRows";

const ALL_AGENTS = "all";

type Sort = "name" | "most-used" | "not-used";

const agentLabel = (agent: InstalledSkill["agents"][number]) =>
  agent.displayName ?? PROVIDER_DISPLAY_NAMES[agent.driver] ?? agent.driver;

export function MySkills({
  environmentId,
  tabs,
  result,
}: {
  readonly environmentId: EnvironmentId;
  readonly tabs: ReactNode;
  readonly result: EnvironmentQueryView<InstalledSkillsResult>;
}) {
  const gt = useGT();
  const [query, setQuery] = useState("");
  const [agentFilter, setAgentFilter] = useState<string>(ALL_AGENTS);
  const [sort, setSort] = useState<Sort>("name");
  const [openPath, setOpenPath] = useState<string | null>(null);
  const [changing, setChanging] = useState<{
    readonly kind: "update" | "remove";
    readonly name: string;
  } | null>(null);
  const canChange = useAtomValue(serverEnvironment.removeSkill.permissionAtom(environmentId));
  const updateSkill = useAtomCommand(serverEnvironment.updateSkill, { reportFailure: false });
  const removeSkill = useAtomCommand(serverEnvironment.removeSkill, { reportFailure: false });
  const usage = useEnvironmentQuery(serverEnvironment.skillUsage({ environmentId, input: {} }));
  const all = result.data?.skills ?? [];
  const agents = [
    ...new Map(
      all.flatMap((skill) => skill.agents).map((agent) => [agent.instanceId, agent]),
    ).values(),
  ];
  const usesOf = (skill: InstalledSkill) =>
    usage.data ? installedSkillUses(skill, usage.data.skills) : null;
  const matching = filterInstalledSkills(all, query)
    .filter(
      (skill) =>
        agentFilter === ALL_AGENTS ||
        skill.agents.some((agent) => agent.instanceId === agentFilter),
    )
    .map((skill) => ({ skill, uses: usesOf(skill) }))
    .filter(({ uses }) => sort !== "not-used" || uses === 0);
  const shown =
    sort === "most-used"
      ? matching.toSorted((left, right) => (right.uses ?? 0) - (left.uses ?? 0))
      : matching;
  const fakes = all.filter((skill) => skill.fake);
  const count = shown.length;
  const days = usage.data?.days ?? 0;
  const open = all.find((skill) => skill.path === openPath);
  const sortLabel = (value: Sort) =>
    value === "name" ? gt`By name` : value === "most-used" ? gt`Most used` : gt`Not used`;
  return (
    <SettingsSection
      id="skills"
      title={gt`Skills`}
      headerAction={tabs}
      description={
        <T>
          Skills your agents can use in every project on this environment. Uses are counted from the
          chat logs that Claude Code and Codex keep there.
        </T>
      }
    >
      <SkillsToolbar label={gt`Search my skills`} value={query} onChange={setQuery}>
        <div className="w-36">
          <Select
            value={agentFilter}
            onValueChange={(value) => {
              if (value !== null) setAgentFilter(value);
            }}
          >
            <SelectTrigger aria-label={gt`Show skills of`} size="sm">
              <SelectValue>
                {agentFilter === ALL_AGENTS
                  ? gt`All agents`
                  : agents.filter((agent) => agent.instanceId === agentFilter).map(agentLabel)}
              </SelectValue>
            </SelectTrigger>
            <SelectPopup>
              <SelectItem value={ALL_AGENTS}>
                <T>All agents</T>
              </SelectItem>
              {agents.map((agent) => (
                <SelectItem key={agent.instanceId} value={agent.instanceId}>
                  {agentLabel(agent)}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        </div>
        <div className="w-36">
          <Select
            value={sort}
            onValueChange={(value) => {
              if (value !== null) setSort(value);
            }}
          >
            <SelectTrigger aria-label={gt`Sort my skills`} size="sm">
              <SelectValue>{sortLabel(sort)}</SelectValue>
            </SelectTrigger>
            <SelectPopup>
              {(["name", "most-used", "not-used"] as const).map((value) => (
                <SelectItem key={value} value={value} disabled={value !== "name" && !usage.data}>
                  {sortLabel(value)}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        </div>
        <span role="status" className="shrink-0 text-xs text-muted-foreground tabular-nums">
          {result.data === null
            ? null
            : gt`${plural(
                { count },
                { one: part`${{ count }} skill`, other: part`${{ count }} skills` },
              )}`}
        </span>
        <Button
          size="sm"
          variant="outline"
          disabled={result.isPending}
          aria-busy={result.isPending}
          onClick={result.refresh}
        >
          {result.isPending && result.data !== null ? <Spinner aria-hidden /> : null}
          <T>Refresh</T>
        </Button>
      </SkillsToolbar>
      {fakes.length === 0 ? null : (
        <div className="p-3 sm:px-4">
          <Alert variant="error">
            <AlertDescription>
              <T>
                These skills match known malware that steals passwords. Delete them, then change
                your passwords: <Var>{fakes.map((skill) => skill.path).join(", ")}</Var>
              </T>
            </AlertDescription>
          </Alert>
        </div>
      )}
      <SkillsQueryNotice result={result} loading={<T>Asking your agents for their skills…</T>} />
      {result.data !== null && count === 0 ? <NoSkills /> : null}
      {shown.map(({ skill, uses }) => (
        <SkillRow
          key={skill.path}
          name={formatProviderSkillDisplayName(skill)}
          badge={
            <>
              <SkillSourceBadge kind={resolveProviderSkillSourceKind(skill)} />
              {skill.fake ? (
                <Badge variant="error">
                  <T>Malware</T>
                </Badge>
              ) : null}
            </>
          }
          detail={skill.description}
          onOpen={() => setOpenPath(skill.path)}
        >
          {uses === null ? null : (
            <span className="text-end text-xs text-muted-foreground tabular-nums">
              {uses === 0
                ? gt`Not used`
                : gt`${plural(
                    { count: uses },
                    { one: part`${{ count: uses }} use`, other: part`${{ count: uses }} uses` },
                  )}`}
              <span className="block text-muted-foreground/70">{gt`in ${{ days }} days`}</span>
            </span>
          )}
          <SkillAgents skill={skill} />
        </SkillRow>
      ))}
      {open ? (
        <InstalledSkillDialog
          key={open.path}
          environmentId={environmentId}
          skill={open}
          onClose={() => setOpenPath(null)}
        >
          {canChange && open.managed ? (
            (["remove", "update"] as const).map((kind) => (
              <Button
                key={kind}
                size="sm"
                variant={kind === "remove" ? "destructive-outline" : "outline"}
                onClick={() => {
                  if (open.managed) setChanging({ kind, name: open.managed.name });
                  setOpenPath(null);
                }}
              >
                {kind === "remove" ? <T>Remove</T> : <T>Update</T>}
              </Button>
            ))
          ) : (
            <p className="text-xs text-muted-foreground">
              <T>
                Only skills added with Install or the skills CLI can be updated or removed here.
              </T>
            </p>
          )}
        </InstalledSkillDialog>
      ) : null}
      {changing ? (
        <SkillConfirmDialog
          title={
            changing.kind === "remove" ? (
              <T>
                Remove <Var>{changing.name}</Var>?
              </T>
            ) : (
              <T>
                Update <Var>{changing.name}</Var>?
              </T>
            )
          }
          description={
            changing.kind === "remove" ? (
              <T>This deletes the skill for all your agents, with any changes you made to it.</T>
            ) : (
              <T>This gets the newest version. Any changes you made to the skill are replaced.</T>
            )
          }
          action={changing.kind === "remove" ? gt`Remove` : gt`Update`}
          destructive={changing.kind === "remove"}
          onConfirm={() =>
            (changing.kind === "remove" ? removeSkill : updateSkill)({
              environmentId,
              input: { name: changing.name },
            })
          }
          onDone={() => {
            const { name } = changing;
            toastManager.add({
              type: "success",
              title: changing.kind === "remove" ? gt`Removed ${{ name }}` : gt`Updated ${{ name }}`,
            });
            result.refresh();
          }}
          onClose={() => setChanging(null)}
        />
      ) : null}
    </SettingsSection>
  );
}

function SkillAgents({ skill }: { readonly skill: InstalledSkill }) {
  const gt = useGT();
  return (
    <span className="flex shrink-0 items-center gap-1.5">
      {skill.agents.map((agent) => {
        const name = agentLabel(agent);
        const label = agent.enabled ? name : gt`${{ agent: name }} (off)`;
        return (
          <SharedTooltipTrigger
            key={agent.instanceId}
            render={
              <span
                role="img"
                aria-label={label}
                className={cn("inline-flex", !agent.enabled && "opacity-40")}
              />
            }
            label={label}
          >
            <ProviderInstanceIcon
              driverKind={agent.driver}
              displayName={name}
              badgeContent="none"
              iconClassName="size-4"
            />
          </SharedTooltipTrigger>
        );
      })}
    </span>
  );
}

function InstalledSkillDialog({
  environmentId,
  skill,
  onClose,
  children,
}: {
  readonly environmentId: EnvironmentId;
  readonly skill: InstalledSkill;
  readonly onClose: () => void;
  readonly children: ReactNode;
}) {
  const [file, setFile] = useState<string | null>(null);
  const { path } = skill;
  const contents = useEnvironmentQuery(
    serverEnvironment.installedSkillContents({
      environmentId,
      input: file === null ? { path } : { path, file },
    }),
  );
  return (
    <SkillDetailDialog
      title={formatProviderSkillDisplayName(skill)}
      description={
        <>
          {skill.description === undefined ? null : <p dir="auto">{skill.description}</p>}
          <p dir="ltr" className="mt-1 font-mono text-xs wrap-anywhere">
            {path}
          </p>
        </>
      }
      contents={contents}
      onFileChange={setFile}
      onClose={onClose}
    >
      {children}
    </SkillDetailDialog>
  );
}
