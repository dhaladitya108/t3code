import { SKILLS_BROWSE_QUERY_MAX_LENGTH } from "@t3tools/contracts/skillsCatalog";
import { T } from "gt-react";
import { SearchIcon } from "lucide-react";
import type { ReactNode } from "react";

import type { EnvironmentQueryView } from "../../state/query";
import { Alert, AlertAction, AlertDescription } from "../ui/alert";
import { Button } from "../ui/button";
import { InputGroup, InputGroupAddon, InputGroupInput } from "../ui/input-group";
import { Spinner } from "../ui/spinner";

export function SkillRow({
  name,
  leading,
  badge,
  detail,
  onOpen,
  children,
}: {
  readonly name: string;
  readonly leading?: ReactNode;
  readonly badge: ReactNode;
  readonly detail: ReactNode;
  readonly onOpen: () => void;
  readonly children: ReactNode;
}) {
  return (
    <div
      data-slot="settings-row"
      className="relative flex items-center gap-3 px-3 py-3 hover:bg-accent/30 sm:px-4"
    >
      {leading}
      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 items-center gap-2">
          <h3 dir="auto" className="min-w-0 truncate text-sm font-medium text-foreground">
            {/* Covers the row, so a click anywhere but on its buttons opens the skill. */}
            <button
              type="button"
              className="rounded-sm outline-none after:absolute after:inset-0 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
              onClick={onOpen}
            >
              {name}
            </button>
          </h3>
          {badge}
        </div>
        {detail ? (
          <p dir="auto" className="truncate text-xs text-muted-foreground">
            {detail}
          </p>
        ) : null}
      </div>
      <div className="relative flex shrink-0 items-center gap-3">{children}</div>
    </div>
  );
}

export function SkillsToolbar({
  label,
  value,
  onChange,
  children,
}: {
  readonly label: string;
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly children: ReactNode;
}) {
  return (
    <div className="flex flex-wrap items-center gap-3 px-3 py-3 sm:px-4">
      <div className="min-w-48 flex-1">
        <InputGroup>
          <InputGroupAddon>
            <SearchIcon />
          </InputGroupAddon>
          <InputGroupInput
            aria-label={label}
            maxLength={SKILLS_BROWSE_QUERY_MAX_LENGTH}
            onChange={(event) => onChange(event.currentTarget.value)}
            placeholder={label}
            role="searchbox"
            size="sm"
            type="text"
            value={value}
          />
        </InputGroup>
      </div>
      {children}
    </div>
  );
}

export function SkillsQueryNotice({
  result,
  loading,
}: {
  readonly result: EnvironmentQueryView<unknown>;
  readonly loading: ReactNode;
}) {
  if (result.error !== null) {
    return (
      <div className="p-3 sm:px-4">
        <Alert variant="error" role="status">
          <AlertDescription>{result.error}</AlertDescription>
          <AlertAction>
            <Button
              size="xs"
              variant="outline"
              disabled={result.isPending}
              onClick={result.refresh}
            >
              <T>Try again</T>
            </Button>
          </AlertAction>
        </Alert>
      </div>
    );
  }
  if (result.data !== null) return null;
  return (
    <div
      role="status"
      className="flex min-h-28 items-center justify-center gap-2 text-sm text-muted-foreground"
    >
      <Spinner aria-hidden size="sm" />
      {loading}
    </div>
  );
}

export function NoSkills() {
  return (
    <p className="px-4 py-10 text-center text-sm text-muted-foreground">
      <T>No skills found</T>
    </p>
  );
}
