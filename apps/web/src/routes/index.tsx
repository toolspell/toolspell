import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { CommandId, WorkspaceId } from "@toolspell/contracts";
import { createFileRoute, Link } from "@tanstack/react-router";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";

import { InlineForm } from "~/components/InlineForm";
import { ListSkeleton } from "~/components/ListSkeleton";
import { LiveViewFailure } from "~/components/LiveViewFailure";
import { Card } from "~/components/ui/card";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "~/components/ui/empty";
import { atoms, newId } from "~/client";
import { useAtomCommand } from "~/hooks/useAtomCommand";

export const Route = createFileRoute("/")({ component: WorkspacesPage });

function WorkspacesPage() {
  const result = useAtomValue(atoms.workspacesAtom);
  const retry = useAtomRefresh(atoms.workspacesAtom);
  const view = AsyncResult.value(result);
  const dispatch = useAtomCommand(atoms.dispatch);
  const navigate = Route.useNavigate();

  const create = async (name: string) => {
    const workspaceId = WorkspaceId.make(newId());
    const result = await dispatch({
      type: "workspace.create",
      commandId: CommandId.make(newId()),
      workspaceId,
      name,
    });
    if (AsyncResult.isSuccess(result)) {
      await navigate({ to: "/workspaces/$workspaceId", params: { workspaceId } });
    }
    return result;
  };

  return (
    <section className="flex flex-col gap-4">
      <h1 className="text-xl font-semibold">Workspaces</h1>
      <InlineForm
        label="Workspace name"
        placeholder="New workspace name"
        submitLabel="Create"
        onSubmit={create}
      />
      {AsyncResult.isFailure(result) && <LiveViewFailure failure={result} onRetry={retry} />}
      {Option.isNone(view) ? (
        !AsyncResult.isFailure(result) && <ListSkeleton />
      ) : view.value.workspaces.length === 0 ? (
        <Empty>
          <EmptyHeader>
            <EmptyTitle>No workspaces yet</EmptyTitle>
            <EmptyDescription>Create one to start a job.</EmptyDescription>
          </EmptyHeader>
        </Empty>
      ) : (
        <Card>
          <ul className="divide-y">
            {view.value.workspaces.map((workspace) => (
              <li key={workspace.id}>
                <Link
                  to="/workspaces/$workspaceId"
                  params={{ workspaceId: workspace.id }}
                  className="block px-4 py-2 text-sm hover:bg-muted"
                >
                  {workspace.name}
                </Link>
              </li>
            ))}
          </ul>
        </Card>
      )}
    </section>
  );
}
