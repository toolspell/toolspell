import { useAtomSet, useAtomValue } from "@effect/atom-react";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";

import { TriangleAlertIcon } from "lucide-react";

import { Alert, AlertAction, AlertDescription } from "~/components/ui/alert";
import { Button } from "~/components/ui/button";
import { atoms, preferences } from "~/client";
import { resolveVersionMismatch, versionMismatchDismissalKey } from "~/versionSkew";

/** Says so when the server is older than this app, without blocking anything. */
export function VersionSkewNotice() {
  const server = Option.getOrNull(AsyncResult.value(useAtomValue(atoms.serverVersionAtom)));
  const dismissed = useAtomValue(preferences.dismissedVersionSkewAtom);
  const setDismissed = useAtomSet(preferences.dismissedVersionSkewAtom);
  const mismatch = resolveVersionMismatch(server?.serverVersion);
  if (server === null || mismatch === null) return null;
  const key = versionMismatchDismissalKey(server.environmentId, mismatch);
  if (dismissed.includes(key)) return null;
  return (
    <Alert variant="warning" role="status" aria-label="Version mismatch">
      <TriangleAlertIcon aria-hidden />
      <AlertDescription>
        <p>
          This app is version {mismatch.clientVersion}, the Toolspell server{" "}
          {mismatch.serverVersion}. Update the server to the same version.
        </p>
      </AlertDescription>
      <AlertAction>
        <Button variant="ghost" size="xs" onClick={() => setDismissed([...dismissed, key])}>
          Dismiss
        </Button>
      </AlertAction>
    </Alert>
  );
}
