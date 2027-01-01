import type { ImageGeneratorRun } from "@/contracts/images/image-generator";
import { attemptViewSchema, effectiveRequestViewSchema, runResultViewSchema } from "./image-generator-run-evidence-schemas";

export function ImageGeneratorEffectiveEvidence({
  run,
  multipleOutputs,
}: {
  run: ImageGeneratorRun;
  multipleOutputs: boolean;
}) {
  const attemptView = run.attempt === null ? null : attemptViewSchema.safeParse(run.attempt);
  const effectiveView =
    run.effectiveRequest === null ? null : effectiveRequestViewSchema.safeParse(run.effectiveRequest);
  const resultView = run.result === null ? null : runResultViewSchema.safeParse(run.result);
  const submission = resultView?.data?.submission;
  const hasSentEvidence = submission === "confirmed" || (submission === undefined && run.predictionId !== null);
  const effectiveFields = effectiveView?.data?.providerRequest ?? effectiveView?.data?.providerControls ?? {};
  return (
    <>
      {effectiveView !== null && effectiveView.success ? (
        <details className="mb-6 rounded-card border border-ink-600 bg-ink-850 p-4">
          <summary className="cursor-pointer text-xs font-medium tracking-wide text-paper-400 uppercase">
            Effective request
          </summary>
          <p className="mt-2 text-xs text-paper-500">
            The preview records the provider fields, requested shape, and planned reference slots before submission.
            The result below shows any submission evidence.
          </p>
          <div className="mt-3 flex flex-col gap-3">
            <div>
              <h3 className="text-[11px] tracking-wide text-paper-500 uppercase">Shape</h3>
              <p className="mt-1 text-xs text-paper-300">
                {effectiveView.data.shape.field === null || effectiveView.data.shape.value === null
                  ? "The preview omits a provider shape field."
                  : `${effectiveView.data.shape.field} = ${JSON.stringify(effectiveView.data.shape.value)}`}
                {effectiveView.data.postprocess.cropTarget === null
                  ? " No crop was planned."
                  : ` A crop to ${String(effectiveView.data.postprocess.cropTarget)} was planned; the result below says what happened.`}
              </p>
            </div>
            <div>
              <h3 className="text-[11px] tracking-wide text-paper-500 uppercase">
                Provider fields ({Object.keys(effectiveFields).length})
              </h3>
              {Object.keys(effectiveFields).length === 0 ? (
                <p className="mt-1 text-xs text-paper-500">
                  No provider fields were recorded.
                </p>
              ) : (
                <ul className="mt-1 flex flex-col gap-0.5 text-xs text-paper-300">
                  {Object.entries(effectiveFields).map(([field, value]) => (
                    <li key={field}>
                      <span className="text-paper-500">{field}</span> — <code>{JSON.stringify(value)}</code>
                    </li>
                  ))}
                </ul>
              )}
            </div>
            {effectiveView.data.primaryInputs.length > 0 ? (
              <div>
                <h3 className="text-[11px] tracking-wide text-paper-500 uppercase">Primary images</h3>
                <ol className="mt-1 flex flex-col gap-0.5 text-xs text-paper-300">
                  {effectiveView.data.primaryInputs.map((input) => (
                    <li key={`${input.imageId}-${String(input.requestedPosition)}`}>
                      <span className="text-paper-500">{`#${String(input.requestedPosition)} →`}</span>{" "}
                      {input.providerPosition === null
                        ? "unassigned"
                        : `${input.providerField}[${String(input.providerPosition)}]`}{" "}
                      <code className="break-all">{input.imageId}</code>
                    </li>
                  ))}
                </ol>
              </div>
            ) : null}
            {effectiveView.data.dedicatedInputs.length > 0 ? (
              <div>
                <h3 className="text-[11px] tracking-wide text-paper-500 uppercase">Structural images</h3>
                <ul className="mt-1 flex flex-col gap-0.5 text-xs text-paper-300">
                  {effectiveView.data.dedicatedInputs.map((input) => (
                    <li key={`${input.role}-${input.imageId}`}>
                      <span className="text-paper-500">{input.role} →</span> {input.providerField ?? "unbound"}{" "}
                      <code className="break-all">{input.imageId}</code>
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
            {resultView !== null && resultView.success ? (
              <div>
                <h3 className="text-[11px] tracking-wide text-paper-500 uppercase">
                  {multipleOutputs ? "Representative result" : "Result"}
                </h3>
                <p className="mt-1 text-xs text-paper-300">
                  {resultView.data.submission === "unknown"
                    ? "The provider did not confirm submission."
                    : resultView.data.submission === "not_sent" || !resultView.data.spent
                      ? "No prediction was created."
                      : resultView.data.outputDimensions === null
                        ? "No output dimensions were recorded."
                        : `Returned ${String(resultView.data.outputDimensions.width)}×${String(resultView.data.outputDimensions.height)}.`}
                  {resultView.data.outputDimensions !== null && resultView.data.postprocess.cropTarget !== null
                    ? ` Vesper cropped it to ${String(resultView.data.postprocess.cropTarget)}.`
                    : ""}
                </p>
              </div>
            ) : null}
          </div>
          <pre className="mt-3 overflow-x-auto rounded-card border border-ink-700 bg-ink-950/60 p-2 text-[11px] text-paper-300">
            {JSON.stringify({ effectiveRequest: run.effectiveRequest, result: run.result }, null, 2)}
          </pre>
        </details>
      ) : null}

      {run.attempt !== null ? (
        <details className="mb-6 rounded-card border border-ink-600 bg-ink-850 p-4">
          <summary className="cursor-pointer text-xs font-medium tracking-wide text-paper-400 uppercase">
            Attempt inspector
          </summary>
          <p className="mt-2 text-xs text-paper-500">
            Controls and reference roles recorded for this attempt, including any controls the planner dropped.
          </p>
          {attemptView !== null && attemptView.success ? (
            <div className="mt-3 flex flex-col gap-3">
              <div>
                <h3 className="text-[11px] tracking-wide text-paper-500 uppercase">
                  Applied controls ({Object.keys(attemptView.data.appliedControls).length})
                </h3>
                {Object.keys(attemptView.data.appliedControls).length === 0 ? (
                  <p className="mt-1 text-xs text-paper-500">None reached the payload.</p>
                ) : (
                  <ul className="mt-1 flex flex-col gap-0.5 text-xs text-paper-300">
                    {Object.entries(attemptView.data.appliedControls).map(([control, value]) => (
                      <li key={control}>
                        <span className="text-paper-500">{control}</span> — <code>{JSON.stringify(value)}</code>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
              {attemptView.data.droppedControls.length > 0 ? (
                <div>
                  <h3 className="text-[11px] tracking-wide text-paper-500 uppercase">
                    Dropped controls ({attemptView.data.droppedControls.length})
                  </h3>
                  <ul className="mt-1 flex flex-col gap-0.5 text-xs text-paper-300">
                    {attemptView.data.droppedControls.map((drop, index) => (
                      <li key={`${String(index)}-${drop.control}`}>
                        <span className="text-paper-500">{drop.control}</span> — {drop.reason}
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}
              {hasSentEvidence ? (
                <div>
                  <h3 className="text-[11px] tracking-wide text-paper-500 uppercase">
                    Sent reference roles ({attemptView.data.sentReferenceRoles.length})
                  </h3>
                  {attemptView.data.sentReferenceRoles.length === 0 ? (
                    <p className="mt-1 text-xs text-paper-500">None — a prompt-only payload.</p>
                  ) : (
                    <ol className="mt-1 flex flex-col gap-0.5 text-xs text-paper-300">
                      {attemptView.data.sentReferenceRoles.map((role, index) => (
                        <li key={`${String(index)}-${role}`}>
                          <span className="text-paper-500">Image {index + 1} —</span> {role}
                        </li>
                      ))}
                    </ol>
                  )}
                </div>
              ) : null}
              {attemptView.data.seed !== null ? (
                <p className="text-xs text-paper-500">{`Resolved seed ${String(attemptView.data.seed)}.`}</p>
              ) : null}
            </div>
          ) : null}
          <pre className="mt-3 overflow-x-auto rounded-card border border-ink-700 bg-ink-950/60 p-2 text-[11px] text-paper-300">
            {JSON.stringify(run.attempt, null, 2)}
          </pre>
        </details>
      ) : null}
    </>
  );
}
