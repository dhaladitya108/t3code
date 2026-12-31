import type * as Cause from "effect/Cause";
import { T, useMessages } from "gt-react";
import { type ReactNode, useState } from "react";

import { formatEnvironmentQueryError } from "../../state/query";
import {
  AlertDialog,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";

type ActionResult =
  | { readonly _tag: "Success" }
  | { readonly _tag: "Failure"; readonly cause: Cause.Cause<unknown> };

/** Asks before changing a skill, and stays open until the change is done or has failed. */
export function SkillConfirmDialog({
  title,
  description,
  action,
  destructive = false,
  extra,
  onConfirm,
  onDone,
  onClose,
}: {
  readonly title: ReactNode;
  readonly description: ReactNode;
  readonly action: string;
  readonly destructive?: boolean;
  readonly extra?: ReactNode;
  readonly onConfirm: () => Promise<ActionResult>;
  readonly onDone: () => void;
  readonly onClose: () => void;
}) {
  const m = useMessages();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const confirm = async () => {
    setPending(true);
    setError(null);
    const result = await onConfirm();
    setPending(false);
    if (result._tag === "Failure") {
      setError(formatEnvironmentQueryError(result.cause, m));
      return;
    }
    onDone();
    onClose();
  };
  return (
    <AlertDialog
      open
      onOpenChange={(open) => {
        if (!open && !pending) onClose();
      }}
    >
      <AlertDialogPopup>
        <AlertDialogHeader>
          <AlertDialogTitle>{title}</AlertDialogTitle>
          <AlertDialogDescription render={<div />} className="space-y-2">
            {description}
          </AlertDialogDescription>
          {error === null ? null : (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          )}
        </AlertDialogHeader>
        <AlertDialogFooter>
          {pending ? null : extra}
          <Button variant="ghost" disabled={pending} onClick={onClose}>
            <T>Cancel</T>
          </Button>
          <Button
            variant={destructive ? "destructive" : "default"}
            aria-busy={pending}
            disabled={pending}
            onClick={() => void confirm()}
          >
            {pending ? <Spinner aria-hidden /> : null}
            {action}
          </Button>
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
}
