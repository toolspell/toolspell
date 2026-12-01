import {
  isAtomCommandInterrupted,
  reportFailure,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@toolspell/client-runtime/state/command";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useState, type FormEvent } from "react";

import { Button } from "~/components/ui/button";
import { FieldError } from "~/components/ui/field";
import { Input } from "~/components/ui/input";
import { Spinner } from "~/components/ui/spinner";
import { errorMessage } from "~/client";
import { useDelayedStatus } from "~/hooks/useDelayedStatus";

/**
 * One text field and a submit button. Clears on success and shows the error otherwise, also when
 * `onSubmit` rejects; an aborted submit keeps the text and shows nothing.
 */
export function InlineForm({
  label,
  placeholder,
  submitLabel,
  onSubmit,
}: {
  readonly label: string;
  readonly placeholder: string;
  readonly submitLabel: string;
  readonly onSubmit: (value: string) => Promise<AtomCommandResult<unknown, unknown>>;
}) {
  const [value, setValue] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const slow = useDelayedStatus(pending);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (value.trim() === "") return;
    setPending(true);
    setError(null);
    // A command settles, but the handler around it can still throw, as a navigation after it can.
    void onSubmit(value.trim()).then(
      (result) => {
        setPending(false);
        if (AsyncResult.isSuccess(result)) setValue("");
        else if (!isAtomCommandInterrupted(result)) {
          setError(errorMessage(squashAtomCommandFailure(result)));
        }
      },
      (thrown: unknown) => {
        reportFailure("InlineForm.submit", Cause.die(thrown));
        setPending(false);
        setError(errorMessage(thrown));
      },
    );
  };

  return (
    <form onSubmit={submit} className="flex flex-col gap-1">
      <div className="flex gap-2">
        <Input
          aria-label={label}
          placeholder={placeholder}
          value={value}
          onChange={(event) => setValue(event.target.value)}
        />
        <Button type="submit" disabled={pending || value.trim() === ""}>
          {slow && <Spinner data-icon="inline-start" />}
          {submitLabel}
        </Button>
      </div>
      {error && <FieldError>{error}</FieldError>}
    </form>
  );
}
