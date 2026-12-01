// Adapted from T3 Code (MIT): apps/web/src/routes/__root.tsx (RootRouteErrorView).
import { Link, useLocation, useRouter, type ErrorComponentProps } from "@tanstack/react-router";
import { CheckIcon, CircleAlertIcon, CompassIcon, CopyIcon } from "lucide-react";
import { useState } from "react";

import { Button } from "~/components/ui/button";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "~/components/ui/empty";
import { errorMessage } from "~/client";
import { isChunkLoadError } from "~/lib/chunkReloadGuard";
import { buildErrorReport, copyText } from "~/lib/errorReport";

const reload = () => window.location.reload();

/**
 * A route that threw, with a report to copy into a bug report. The app shell stays, so the user
 * can also navigate away.
 */
export function RouteError({ error }: ErrorComponentProps) {
  const router = useRouter();
  // The router's path, never the address: it carries no query or hash, where tokens live.
  const path = useLocation({ select: (location) => location.pathname });
  const [time] = useState(() => new Date().toISOString());
  const report = buildErrorReport(error, { path, time });
  // A failed chunk import is cached for the document; only a reload retries it.
  const retry = isChunkLoadError(error) ? reload : () => void router.invalidate();
  return (
    <Empty>
      <EmptyHeader>
        <EmptyMedia variant="icon">
          <CircleAlertIcon />
        </EmptyMedia>
        <EmptyTitle>Something went wrong</EmptyTitle>
        <EmptyDescription>{errorMessage(error)}</EmptyDescription>
      </EmptyHeader>
      <EmptyContent>
        <div className="flex flex-wrap justify-center gap-2">
          <Button onClick={retry}>Try again</Button>
          <Button variant="outline" onClick={reload}>
            Reload
          </Button>
          <CopyReportButton report={report} />
        </div>
      </EmptyContent>
      <pre
        role="region"
        aria-label="Error report"
        tabIndex={0}
        className="max-h-64 w-full max-w-2xl overflow-auto rounded-md border p-3 text-left text-xs whitespace-pre-wrap"
      >
        {report}
      </pre>
    </Empty>
  );
}

function CopyReportButton({ report }: { readonly report: string }) {
  const [copied, setCopied] = useState<boolean | null>(null);
  const copy = async () => setCopied(await copyText(report));
  return (
    <Button variant="outline" onClick={copy}>
      {copied ? <CheckIcon data-icon="inline-start" /> : <CopyIcon data-icon="inline-start" />}
      {copied === null
        ? "Copy error report"
        : copied
          ? "Copied"
          : "Copy blocked. Select the report to copy it."}
    </Button>
  );
}

export function RouteNotFound() {
  return (
    <Empty>
      <EmptyHeader>
        <EmptyMedia variant="icon">
          <CompassIcon />
        </EmptyMedia>
        <EmptyTitle>Page not found</EmptyTitle>
        <EmptyDescription>This link does not point to a page in Toolspell.</EmptyDescription>
      </EmptyHeader>
      <EmptyContent>
        <Button render={<Link to="/" />}>Go to workspaces</Button>
      </EmptyContent>
    </Empty>
  );
}
