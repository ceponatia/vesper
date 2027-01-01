import type { ReactNode } from "react";
import { isUndisclosedProviderVersion, providerVersionsDisagree } from "@vesper/image-system/catalog";
import type { ImageRenderControls } from "@vesper/image-system";
import type { ImageGeneratorRun } from "@/contracts/images/image-generator";
import { imageGeneratorRoleLabel } from "./image-generator-copy";
import { RecordedImage } from "./image-generator-run-assets";
import { providerAttemptViewSchema } from "./image-generator-run-evidence-schemas";

/**
 * How one attempt ended, in English.
 *
 * A Record with a verbatim fallback rather than an exhaustive switch, because
 * the outcome crosses the wire as a loose string: an outcome a newer deploy
 * writes is better shown as its own stable name than mistranslated into one of
 * these — the same rule the failure copy keeps for a code from another
 * vocabulary.
 *
 * The distinction the words have to carry is the one the single prediction id
 * could not: `failed` and `render_timeout` are a model that RAN, while
 * `aborted_before_start` and `startup_timeout` never rendered anything and
 * taught nothing about the model.
 */
const PROVIDER_ATTEMPT_OUTCOMES: Record<string, string> = {
  succeeded: "succeeded",
  failed: "ran and failed",
  canceled: "canceled — from the provider dashboard, or by an operator",
  aborted_before_start: "abandoned in the queue — it never started",
  startup_timeout: "canceled here — it outwaited the startup budget",
  render_timeout: "started, then outran the render budget",
};

/** A recorded span in the units a person reads it in. */
function spanText(ms: number): string {
  if (ms >= 60_000) return `${String(Math.floor(ms / 60_000))}m ${String(Math.round((ms % 60_000) / 1000))}s`;
  if (ms >= 1000) return `${(ms / 1000).toFixed(1)}s`;
  return `${String(Math.round(ms))}ms`;
}

/** One labelled fact in the recorded-request grid. */
function Fact({ label, value }: { label: string; value: ReactNode }) {
  return (
    <div>
      <dt className="text-[11px] tracking-wide text-paper-500 uppercase">{label}</dt>
      <dd className="mt-0.5 text-xs break-words text-paper-300">{value}</dd>
    </div>
  );
}

/**
 * Every explicit control the run recorded, in words. Exhaustive over the
 * stored shape so a control set through the API still reads back here.
 */
function controlEntries(controls: ImageRenderControls): string[] {
  const entries: string[] = [];
  if (controls.seed !== undefined) entries.push(`seed ${String(controls.seed)}`);
  if (controls.negativePrompt !== undefined) entries.push(`negative prompt “${controls.negativePrompt}”`);
  if (controls.guidance !== undefined) entries.push(`guidance ${String(controls.guidance)}`);
  if (controls.steps !== undefined) entries.push(`steps ${String(controls.steps)}`);
  if (controls.editStrength !== undefined) entries.push(`edit strength ${String(controls.editStrength)}`);
  if (controls.outputCount !== undefined) entries.push(`output count ${String(controls.outputCount)}`);
  if (controls.coherentSet !== undefined) entries.push(`coherent set ${String(controls.coherentSet)}`);
  if (controls.thinkingMode !== undefined) entries.push(`thinking mode ${String(controls.thinkingMode)}`);
  if (controls.fastMode !== undefined) entries.push(`fast mode ${String(controls.fastMode)}`);
  if (controls.resolution !== undefined) entries.push(`resolution ${controls.resolution}`);
  if (controls.width !== undefined) entries.push(`width ${String(controls.width)}`);
  if (controls.height !== undefined) entries.push(`height ${String(controls.height)}`);
  if (controls.lora !== undefined) {
    entries.push(
      `LoRA ${controls.lora.id}${controls.lora.scale !== undefined ? ` @ ${String(controls.lora.scale)}` : ""}`,
    );
  }
  return entries;
}


export function ImageGeneratorRecordedRequest({
  run,
  modelLabel,
  isLayerize,
  multipleOutputs,
  onEnlarge,
}: {
  run: ImageGeneratorRun;
  modelLabel: string;
  isLayerize: boolean;
  multipleOutputs: boolean;
  onEnlarge: (imageId: string) => void;
}) {
  const versionsDisagree = providerVersionsDisagree(run.requestedVersionId, run.executedVersionId);
  const versionUndisclosed = run.requestedVersionId !== null && isUndisclosedProviderVersion(run.executedVersionId);
  const controls = controlEntries(run.controls);
  const advanced = Object.entries(run.providerInputs);
  // Element by element, so one unreadable record costs its own line rather than
  // the whole list — the same reading every other stored bag on this page gets.
  const providerAttempts = (run.providerAttempts ?? []).flatMap((entry) => {
    const parsed = providerAttemptViewSchema.safeParse(entry);
    return parsed.success ? [parsed.data] : [];
  });
  return (
    <section className="mb-6 rounded-card border border-ink-600 bg-ink-850 p-4">
      <h2 className="text-xs font-medium tracking-wide text-paper-400 uppercase">Recorded request</h2>
      <dl className="mt-3 grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        <Fact label="Model" value={modelLabel} />
        <Fact label="Endpoint" value={<code className="break-all">{run.modelSlug}</code>} />
        <Fact
          label="Requested version"
          value={
            <>
              <code className="break-all">{run.requestedVersionId ?? "—"}</code>
              {run.versionPolicy === "captured" ? " — replayed from the source run" : ""}
            </>
          }
        />
        <Fact label="Executed version" value={<code className="break-all">{run.executedVersionId ?? "—"}</code>} />
        {/* Named on a fan-out, because this column describes ONE pass and the
            page is showing several images. Without the qualifier an operator
            reading a grid would attach this id to whichever tile they were
            looking at. */}
        <Fact
          label="Prediction"
          value={
            <>
              <code className="break-all">{run.predictionId ?? "—"}</code>
              {multipleOutputs ? " — the pass that stored the first image" : ""}
            </>
          }
        />
        {isLayerize ? (
          <Fact label="Maximum output files" value={run.layerize?.maxOutputs ?? "—"} />
        ) : (
          <Fact
            label="Explicit controls"
            value={controls.length > 0 ? controls.join(" · ") : "— none; the model’s own defaults ruled"}
          />
        )}
        <Fact
          label="Advanced model inputs"
          value={
            advanced.length > 0
              ? advanced.map(([field, value]) => `${field} = ${String(value)}`).join(" · ")
              : "— none sent"
          }
        />
      </dl>
      {versionsDisagree ? (
        <p className="mt-3 text-xs text-danger-300">
          The provider ran a different version than this run pinned. Treat anything concluded from it as suspect
          until the pin is re-resolved.
        </p>
      ) : versionUndisclosed ? (
        <p className="mt-3 text-xs text-paper-500">
          The provider does not disclose which version ran; the requested pin was validated when the prediction was
          created.
        </p>
      ) : null}

      {providerAttempts.length > 0 ? (
        <div className="mt-4">
          <h3 className="text-[11px] tracking-wide text-paper-500 uppercase">
            Provider attempts ({providerAttempts.length})
          </h3>
          <ol className="mt-1 flex flex-col gap-0.5 text-xs text-paper-300">
            {providerAttempts.map((attempt, index) => (
              <li key={`${String(index)}-${attempt.predictionId}`}>
                <span className="text-paper-500">{`#${String(index + 1)} —`}</span>{" "}
                {PROVIDER_ATTEMPT_OUTCOMES[attempt.outcome] ?? attempt.outcome}
                {attempt.queuedMs === null ? "" : ` · queued ${spanText(attempt.queuedMs)}`}
                {attempt.renderMs === null ? "" : ` · rendered ${spanText(attempt.renderMs)}`}{" "}
                <code className="break-all">{attempt.predictionId}</code>
              </li>
            ))}
          </ol>
          <p className="mt-1 text-xs text-paper-500">
            {"Every prediction this run created, oldest first — recorded when it executed under the bench's "}
            {"two-phase budget. "}
            {multipleOutputs
              ? "The Prediction above is not the last of them: it names the pass the Result, Executed version and timings all describe — the first image this run stored."
              : "The Prediction above is the last of them."}
          </p>
        </div>
      ) : null}

      <div className="mt-4">
        <h3 className="text-[11px] tracking-wide text-paper-500 uppercase">
          {isLayerize ? "Source image" : `Ordered inputs (${String(run.inputs.primary.length + run.inputs.dedicated.length)})`}
        </h3>
        {run.inputs.primary.length === 0 && run.inputs.dedicated.length === 0 ? (
          <p className="mt-1 text-xs text-paper-500">{isLayerize ? "No source image was recorded." : "None — a prompt-only run."}</p>
        ) : (
          <ol className="mt-2 grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4">
            {run.inputs.primary.map((input, index) => {
              const slot = isLayerize ? "Layerize source image" : `Image ${String(index + 1)}`;
              return (
                <li key={`primary-${String(index)}`} className="flex flex-col gap-1">
                  <RecordedImage imageId={input.imageId} label={slot} onEnlarge={onEnlarge} />
                  <p className="text-[11px] text-paper-300">
                    <span className="text-paper-500">{slot}</span>
                    {isLayerize ? null : " — plain reference"}
                    {input.purpose !== undefined
                      ? ` · recorded purpose: ${imageGeneratorRoleLabel(input.purpose)}`
                      : ""}
                  </p>
                  <code className="text-[10px] break-all text-paper-500">{input.imageId}</code>
                </li>
              );
            })}
            {run.inputs.dedicated.map((input) => {
              const label = `${imageGeneratorRoleLabel(input.role)} (dedicated input)`;
              return (
                <li key={`dedicated-${input.role}`} className="flex flex-col gap-1">
                  <RecordedImage imageId={input.imageId} label={label} onEnlarge={onEnlarge} />
                  <p className="text-[11px] text-paper-300">
                    <span className="text-paper-500">{imageGeneratorRoleLabel(input.role)}</span>
                    {" — dedicated structural input"}
                  </p>
                  <code className="text-[10px] break-all text-paper-500">{input.imageId}</code>
                </li>
              );
            })}
          </ol>
        )}
        {!isLayerize && run.inputs.primary.length > 0 ? (
          <p className="mt-2 text-xs text-paper-500">
            {"Primary references are sent under the neutral reference role in this order; a recorded purpose is "}
            {"provenance only and never changed the request."}
          </p>
        ) : null}
      </div>
    </section>
  );
}
