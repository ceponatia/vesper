"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useRef, useState } from "react";
import { useAsyncData } from "@/components/hooks/use-async";
import { PageContainer } from "@/components/shell/app-shell";
import { Button } from "@/components/ui/button";
import { ErrorState } from "@/components/ui/error-state";
import { Skeleton } from "@/components/ui/skeleton";
import { useToast } from "@/components/ui/toast";
import type { PlaytestRun } from "@/contracts/turns/chat-playtest";
import { playtestsApi } from "@/lib/client/api/playtests";

function useStartPlaytest() {
  const router = useRouter();
  const toast = useToast();
  const starting = useRef(false);
  const [busy, setBusy] = useState(false);
  const start = async (fixtureId: string) => {
    if (starting.current) return;
    starting.current = true;
    setBusy(true);
    try {
      const result = await playtestsApi.start(fixtureId);
      if (result.ok) router.push(`/admin/playtests/${encodeURIComponent(result.data.chatId)}`);
      else toast.push({ title: "Couldn’t start the scenario", description: result.error.message, tone: "error" });
    } finally {
      starting.current = false;
      setBusy(false);
    }
  };
  return { start, busy };
}

export function ChatPlaytestIndexPage() {
  const list = useAsyncData(playtestsApi.list, []);
  const { start, busy } = useStartPlaytest();
  return (
    <PageContainer>
      <h1 className="prose-display mb-4 text-2xl">Character Chat playtests</h1>
      {list.loading ? (
        <Skeleton className="h-20 w-full" />
      ) : list.error ? (
        <ErrorState error={list.error} onRetry={() => list.reload()} />
      ) : (
        <ul className="space-y-3">
          {list.data?.fixtures.map((fixture) => (
            <li key={fixture.id} className="rounded-card border border-ink-600 bg-ink-850 p-4">
              <h2 className="font-medium text-paper-100">{fixture.title}</h2>
              <p className="mb-3 text-sm text-paper-400">{fixture.brief}</p>
              <Button busy={busy} onClick={() => void start(fixture.id)}>Start scenario</Button>
            </li>
          ))}
        </ul>
      )}
    </PageContainer>
  );
}

export function ChatPlaytestRunPage({ chatId }: { chatId: string }) {
  const state = useAsyncData(() => playtestsApi.get(chatId), [chatId]);
  return (
    <PageContainer>
      <Link href="/admin/playtests" className="text-sm text-accent-300 hover:text-accent-200">All playtests</Link>
      <div className="mt-4">
        {state.loading ? (
          <Skeleton className="h-36 w-full" />
        ) : state.error ? (
          <ErrorState error={state.error} onRetry={() => state.reload()} />
        ) : state.data ? (
          <PlaytestRunPanel key={chatId} initialRun={state.data} />
        ) : null}
      </div>
    </PageContainer>
  );
}

function PlaytestRunPanel({ initialRun }: { initialRun: PlaytestRun }) {
  const [run, setRun] = useState(initialRun);
  const [pending, setPending] = useState<string | null>(null);
  const [error, setError] = useState("");
  const { start, busy } = useStartPlaytest();
  const choose = async (actionId: string) => {
    setPending(actionId);
    setError("");
    try {
      const result = await playtestsApi.choose(run.chatId, actionId);
      if (result.ok) setRun(result.data);
      else setError(result.error.message);
    } finally {
      setPending(null);
    }
  };
  return (
    <section className="max-w-2xl space-y-4 rounded-card border border-ink-600 bg-ink-850 p-4">
      <h1 className="prose-display text-2xl">{run.fixture.title}</h1>
      <p className="text-sm text-paper-400">Story clock: {run.clockMinutes} min · With {run.characterName}</p>
      <p className="font-medium text-paper-100">{run.fixture.brief}</p>
      {run.outcome ? (
        <div role="status">
          <h2 className="font-medium text-paper-100">Scenario complete</h2>
          <p className="text-paper-200">{run.outcome.summary}</p>
        </div>
      ) : (
        <>
          <p className="text-paper-200">{run.situation}</p>
          <div className="flex flex-wrap gap-2">
            {run.actions.map((action) => (
              <Button key={action.id} disabled={pending !== null || busy} busy={pending === action.id}
                onClick={() => void choose(action.id)}>
                {action.label} · {action.minutes} min
              </Button>
            ))}
          </div>
        </>
      )}
      {error ? <p role="alert" className="text-sm text-paper-200">{error}</p> : null}
      <div className="flex flex-wrap items-center gap-3">
        <Button variant="ghost" disabled={pending !== null} busy={busy} onClick={() => void start(run.fixture.id)}>
          Start a fresh run
        </Button>
        <Link href={`/chat/${encodeURIComponent(run.chatId)}`} className="text-sm text-accent-300 hover:text-accent-200">
          Open Character Chat
        </Link>
      </div>
    </section>
  );
}
