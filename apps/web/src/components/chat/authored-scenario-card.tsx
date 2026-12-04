"use client";

import { useRouter } from "next/navigation";
import { useRef, useState } from "react";
import { useAsyncData } from "@/components/hooks/use-async";
import { Button } from "@/components/ui/button";
import { ErrorState } from "@/components/ui/error-state";
import { Skeleton } from "@/components/ui/skeleton";
import type { PlaytestRun } from "@/contracts/turns/chat-playtest";
import { chatsApi } from "@/lib/client/api";
import { playtestsApi } from "@/lib/client/api/playtests";

interface ScenarioCardProps {
  chatId: string;
  characterId: string;
  archived: boolean;
  busy: boolean;
  onSettled: () => void;
}

export function AuthoredScenarioCard(props: ScenarioCardProps) {
  const state = useAsyncData(() => playtestsApi.get(props.chatId), [props.chatId]);
  if (state.loading) return <Skeleton className="h-24 w-full" />;
  if (state.error) return <ErrorState error={state.error} onRetry={() => state.reload()} />;
  if (!state.data) return null;
  return <ScenarioChoices {...props} initialRun={state.data} />;
}

function ScenarioChoices({ initialRun, characterId, archived, busy, onSettled }: ScenarioCardProps & { initialRun: PlaytestRun }) {
  const router = useRouter();
  const [run, setRun] = useState(initialRun);
  const inFlight = useRef(false);
  const [pending, setPending] = useState<string | null>(null);
  const [error, setError] = useState("");
  const disabled = busy || pending !== null;
  const choose = async (actionId: string) => {
    if (archived || busy || inFlight.current) return;
    inFlight.current = true;
    setPending(actionId);
    setError("");
    try {
      const result = await playtestsApi.choose(run.chatId, actionId);
      if (result.ok) {
        setRun(result.data);
        onSettled();
      } else {
        setError(result.error.message);
      }
    } finally {
      inFlight.current = false;
      setPending(null);
    }
  };
  const replay = async () => {
    if (busy || inFlight.current) return;
    inFlight.current = true;
    setPending("replay");
    setError("");
    const result = await chatsApi.create({ characterIds: [characterId], memory: "fresh", scenarioId: run.fixture.id });
    if (result.ok) {
      router.push(`/chat/${encodeURIComponent(result.data.id)}`);
      return;
    }
    setError(result.error.message);
    inFlight.current = false;
    setPending(null);
  };

  return (
    <section aria-label="Scenario" className="space-y-3 rounded-card border border-ink-600 bg-ink-850 p-4">
      <h2 className="font-medium text-paper-100">{run.fixture.title}</h2>
      <p className="text-sm text-paper-400">{run.fixture.brief}</p>
      {run.outcome ? (
        <div role="status" className="space-y-1">
          <h3 className="text-sm font-medium text-paper-100">Scenario complete</h3>
          <p className="text-sm text-paper-200">{run.outcome.summary}</p>
        </div>
      ) : (
        <>
          <p className="text-sm text-paper-200">{run.situation}</p>
          {!archived ? (
            <div className="flex flex-wrap gap-2">
              {run.actions.map((action) => (
                <Button key={action.id} size="sm" disabled={disabled} busy={pending === action.id}
                  onClick={() => void choose(action.id)}>
                  {action.label} · {action.minutes} min
                </Button>
              ))}
            </div>
          ) : null}
        </>
      )}
      {error ? <p role="alert" className="text-sm text-danger-300">{error}</p> : null}
      <Button size="sm" variant="quiet" disabled={disabled} busy={pending === "replay"} onClick={() => void replay()}>
        Start a fresh run
      </Button>
    </section>
  );
}
