import { installedSkillNames } from "@t3tools/client-runtime/skillsCatalog";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { T, useGT } from "gt-react";
import { useState } from "react";

import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { ToggleGroup, ToggleGroupItem } from "../ui/toggle-group";
import { MySkills } from "./MySkills";
import { SettingsPageContainer, SettingsSection } from "./settingsLayout";
import { useSettingsScope } from "./SettingsScopeContext";
import { INITIAL_SKILLS_BROWSE_STATE, SkillsBrowse } from "./SkillsBrowse";

export function SkillsSettingsPanel() {
  const gt = useGT();
  const { environment } = useSettingsScope();
  return (
    <SettingsPageContainer>
      {environment === null ? (
        <SettingsSection id="skills" title={gt`Skills`}>
          {null}
        </SettingsSection>
      ) : (
        <Skills key={environment.environmentId} environmentId={environment.environmentId} />
      )}
    </SettingsPageContainer>
  );
}

function Skills({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const [tab, setTab] = useState<"browse" | "mine">("browse");
  const [browse, setBrowse] = useState(INITIAL_SKILLS_BROWSE_STATE);
  // Browse needs it too, to mark what is already installed.
  const installed = useEnvironmentQuery(
    serverEnvironment.installedSkills({ environmentId, input: {} }),
  );
  const tabs = (
    <ToggleGroup
      aria-label={gt`Skills view`}
      value={[tab]}
      onValueChange={([next]) => {
        if (next === "browse" || next === "mine") setTab(next);
      }}
    >
      <ToggleGroupItem value="browse">
        <T>Browse</T>
      </ToggleGroupItem>
      <ToggleGroupItem value="mine">
        <T>My Skills</T>
      </ToggleGroupItem>
    </ToggleGroup>
  );
  return tab === "browse" ? (
    <SkillsBrowse
      environmentId={environmentId}
      tabs={tabs}
      state={browse}
      onStateChange={(change) => setBrowse((state) => ({ ...state, ...change }))}
      installedNames={installedSkillNames(installed.data?.skills ?? [])}
      onInstalled={installed.refresh}
    />
  ) : (
    <MySkills environmentId={environmentId} tabs={tabs} result={installed} />
  );
}
