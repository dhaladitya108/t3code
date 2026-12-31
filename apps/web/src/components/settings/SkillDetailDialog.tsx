import type { SkillContents } from "@t3tools/contracts/skillsCatalog";
import { T, useGT } from "gt-react";
import type { ReactNode } from "react";

import type { EnvironmentQueryView } from "../../state/query";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { ToggleGroup, ToggleGroupItem } from "../ui/toggle-group";
import { SkillsQueryNotice } from "./SkillRows";

/** Shows a skill's files as plain text: rendered Markdown would hide comments and load images. */
export function SkillDetailDialog({
  title,
  description,
  notice,
  contents,
  onFileChange,
  onClose,
  children,
}: {
  readonly title: string;
  readonly description: ReactNode;
  readonly notice?: ReactNode;
  readonly contents: EnvironmentQueryView<SkillContents>;
  readonly onFileChange: (file: string) => void;
  readonly onClose: () => void;
  readonly children: ReactNode;
}) {
  const gt = useGT();
  const { data } = contents;
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogPopup className="max-w-3xl">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription render={<div />}>{description}</DialogDescription>
          {notice}
        </DialogHeader>
        <DialogPanel>
          {data && data.files.length > 1 ? (
            <ToggleGroup
              aria-label={gt`Files`}
              className="flex-wrap"
              value={[data.file]}
              onValueChange={([next]) => {
                if (typeof next === "string") onFileChange(next);
              }}
            >
              {data.files.map((file) => (
                <ToggleGroupItem key={file} value={file}>
                  <span dir="ltr">{file}</span>
                </ToggleGroupItem>
              ))}
            </ToggleGroup>
          ) : null}
          <SkillsQueryNotice result={contents} loading={<T>Loading the skill…</T>} />
          {data ? (
            <pre
              dir="ltr"
              className="rounded-lg border border-border/60 bg-muted/30 p-3 font-mono text-xs leading-relaxed wrap-anywhere whitespace-pre-wrap text-foreground"
            >
              {data.text}
            </pre>
          ) : null}
          {data?.truncated ? (
            <p className="text-xs text-muted-foreground">
              <T>This file is long. Only its start is shown.</T>
            </p>
          ) : null}
        </DialogPanel>
        <DialogFooter>{children}</DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
