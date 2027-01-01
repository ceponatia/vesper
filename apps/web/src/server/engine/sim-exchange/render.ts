import type { ExchangeTrace } from "../chat-exchange-trace";
import { renderCommittedCut, type RenderCutInput, type RenderedCut, type SimRenderContext } from "../sim-narrator";
import type { loadSimPresentationInputs } from "./context";

/** `sim.narrator`'s stage classification, shared by the co-present and retake renderers:
 * `failed` when withheld, `degraded`/`retried` per the render's own signals, else `success`. */
function classifyNarratorRender(rendered: RenderedCut): {
  status: "failed" | "degraded" | "retried" | "success";
  reason?: string;
  attempt: number;
  model: { modelId: string; provider?: string };
} {
  const status: "failed" | "degraded" | "retried" | "success" =
    rendered.status !== "rendered"
      ? "failed"
      : rendered.degraded
        ? "degraded"
        : rendered.attempts > 1
          ? "retried"
          : "success";
  const reason = status === "success" ? undefined : rendered.diagnostics.at(-1);
  return {
    status,
    ...(reason ? { reason } : {}),
    attempt: rendered.attempts,
    model: { modelId: rendered.modelId, ...(rendered.provider ? { provider: rendered.provider } : {}) },
  };
}

/**
 * Render a committed cut with the exchange's frozen presentation inputs and trace its result.
 * Callers own admission, transcript edits and any response to a withheld render.
 */
export async function renderSimExchangeNarration(
  exchangeTrace: ExchangeTrace,
  cut: Pick<RenderCutInput, "branchId" | "engagementId" | "cutId">,
  conversation: Pick<SimRenderContext, "instructionSource" | "playerUtterance" | "narratorInput" |
    "dialogueTail" | "actorNames" | "calendarStart" | "admittedAction"> & {
    conversationSummary: string;
    memory: readonly string[];
  },
  presentation: Awaited<ReturnType<typeof loadSimPresentationInputs>>,
): Promise<RenderedCut> {
  const { conversationSummary, memory } = conversation;
  const rendered = await exchangeTrace.time(
    "sim.narrator",
    "narrator",
    () =>
      renderCommittedCut({
        ...cut,
        conversation: {
          instructionSource: conversation.instructionSource,
          ...(conversation.playerUtterance === undefined ? {} : { playerUtterance: conversation.playerUtterance }),
          ...(conversation.narratorInput === undefined ? {} : { narratorInput: conversation.narratorInput }),
          dialogueTail: conversation.dialogueTail,
          actorNames: conversation.actorNames,
          calendarStart: conversation.calendarStart,
          ...(conversation.admittedAction === undefined ? {} : { admittedAction: conversation.admittedAction }),
          viewpointIsPlayer: true,
          ...(conversationSummary === "" ? {} : { conversationSummary }),
          ...(memory.length === 0 ? {} : { memory }),
          ...presentation,
        },
      }),
    classifyNarratorRender,
  );
  if (rendered.status === "rendered" && rendered.prose !== undefined) {
    exchangeTrace.annotate({
      sim: {
        cutId: rendered.cutId,
        ...(rendered.branchVersion === undefined ? {} : { branchVersion: rendered.branchVersion }),
        ...(rendered.fromSequence === undefined ? {} : { fromSequence: rendered.fromSequence }),
        ...(rendered.throughSequence === undefined ? {} : { throughSequence: rendered.throughSequence }),
      },
      narrator: {
        modelId: rendered.modelId,
        ...(rendered.provider ? { provider: rendered.provider } : {}),
        attempts: rendered.attempts,
        ...(rendered.provenance?.finishReason ? { finishReason: rendered.provenance.finishReason } : {}),
        ...(rendered.provenance?.inputTokens === undefined ? {} : { inputTokens: rendered.provenance.inputTokens }),
        ...(rendered.provenance?.outputTokens === undefined ? {} : { outputTokens: rendered.provenance.outputTokens }),
        ...(rendered.provenance?.instructionHash ? { instructionHash: rendered.provenance.instructionHash } : {}),
        ...(rendered.provenance?.assembledSystemHash
          ? { assembledSystemHash: rendered.provenance.assembledSystemHash }
          : {}),
      },
    });
  }
  return rendered;
}
