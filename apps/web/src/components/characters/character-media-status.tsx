"use client";

import type { CharacterMediaResult } from "@/contracts";
import { useAsyncData } from "@/components/hooks/use-async";
import { usePollWhile } from "@/components/hooks/use-poll-while";
import { Button } from "@/components/ui/button";
import { Tag } from "@/components/ui/tag";
import { characterMediaJobsApi, type CharacterMediaJob } from "@/lib/client/api";
import { characterMediaStatusView } from "./character-media-status-view";

export function useCharacterMediaStatus(characterId: string) {
  const state = useAsyncData(() => characterMediaJobsApi.list(characterId), [characterId]);
  const jobs = state.data?.jobs ?? [];
  const active = jobs.some((job) => job.lifecycle === "queued" || job.lifecycle === "running");

  // The quiet interval discovers work started by a nested tab. Active work
  // tightens the interval even when the activity panel is closed.
  usePollWhile(true, () => state.reload({ silent: true }), active ? 2_500 : 15_000);

  return { jobs, active, error: state.error, loading: state.loading, reload: state.reload };
}

export function CharacterMediaStatus({ status, isUnread, onRetry }: {
  status: ReturnType<typeof useCharacterMediaStatus>;
  isUnread: (job: CharacterMediaJob) => boolean;
  /** Navigate to the owning controls. The author starts any retry there. */
  onRetry: () => void;
}) {
  const { jobs, active, error, loading, reload } = status;

  return (
    <section aria-label="Character media activity" className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="text-sm font-medium text-paper-200">Media activity</h3>
        {active ? <Tag tone="accent">Working</Tag> : null}
      </div>
      {error ? (
        <div role="status" className="flex flex-wrap items-center gap-2 text-xs text-warning">
          <span>{jobs.length > 0 ? "Showing the last update." : "Media status could not refresh."}</span>
          <Button size="sm" variant="quiet" onClick={() => reload()}>
            Retry status
          </Button>
        </div>
      ) : null}
      {jobs.length === 0 && !error ? (
        <p role="status" className="text-xs text-paper-500">{loading ? "Loading media activity…" : "No recent media jobs."}</p>
      ) : null}
      <div className="flex flex-col gap-3" aria-live="polite">
        {jobs.map((job) => {
          const view = characterMediaStatusView(job);
          return (
            <article key={job.id} className="border-t border-ink-700 pt-3">
              <div className="flex items-start justify-between gap-2">
                <p className={
                  view.tone === "danger"
                    ? "text-sm text-danger-300"
                    : view.tone === "ok"
                      ? "text-sm text-ok-400"
                      : "text-sm text-paper-200"
                }>
                  {view.title}
                </p>
                {isUnread(job) ? <span className="text-xs text-accent-300">Unread</span> : null}
              </div>
              <p className="mt-1 text-xs text-paper-500">{view.detail}</p>
              {job.targets.length > 0 ? (
                <p className="mt-0.5 text-xs text-paper-500">Targets: {job.targets.join(", ")}</p>
              ) : null}
              {job.results.length > 0 ? (
                <div className="mt-1 flex flex-wrap gap-x-3 gap-y-1 text-xs">
                  {job.results.map((result) => (
                    <ResultLink key={`${result.kind}:${result.id}`} result={result} />
                  ))}
                </div>
              ) : null}
              {view.retryLabel ? (
                <Button className="mt-2" size="sm" onClick={onRetry}>
                  {view.retryLabel}
                </Button>
              ) : null}
            </article>
          );
        })}
      </div>
    </section>
  );
}

function ResultLink({ result }: { result: CharacterMediaResult }) {
  const label = result.kind === "image"
    ? "Open image"
    : result.kind === "identity_pack"
      ? `Identity ${result.id}`
      : `Attempt ${result.id}`;
  const imageId = result.imageId ?? (result.kind === "image" ? result.id : null);
  return imageId
    ? (
      <a
        className="text-accent-300 hover:text-accent-200"
        href={`/api/images/${imageId}/file`}
        target="_blank"
        rel="noreferrer"
      >
        {label}
      </a>
    )
    : <span className="text-paper-500">{label}</span>;
}
