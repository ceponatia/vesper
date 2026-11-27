import { and, eq } from "drizzle-orm";
import {
  baseImageModelSlug,
  chooseAspect,
  imageModelEditSizesFromReference,
  referenceCapacity,
  reviewedImageProfileControls,
  withReviewedProfileDefaults,
} from "@vesper/image-system/catalog";
import { type ImageLabControlledKind, imageLabRecipeProfile } from "@vesper/image-system/lab";
import type { ImageRenderReference } from "@vesper/image-system";
import { mapImageRenderControls } from "@vesper/image-system/server";
import { diag, type DiagnosticSink } from "@/contracts/diagnostics";
import { db, imageLabExperiments } from "../db";
import {
  carriesRawProviderBag,
  checkControlBinding,
  labFailure,
  labRenderer,
  RAW_BAG_REFUSAL,
  readOrderedInputBytes,
  resolvePinnedLabModel,
  runRecipeIntent,
  settleFailed,
  storeLabRender,
} from "./image-lab-render";
import { type ImageLabExperimentRow, type ImageLabRunPayload, storedInputs, storedSettings } from "./image-lab-store";

/**
 * The two control lanes: the Stage 0 `control_probe` and the production-shaped
 * `controlled` recipes.
 */

// --- control_probe ---------------------------------------------------------

/**
 * The Stage 0 probe, spec §Algorithms steps 1–6.
 *
 * Step order is load-bearing rather than incidental: the version pin is checked
 * BEFORE any byte is read and long before any provider call, because a run
 * against an unidentifiable version answers no question and must not be paid
 * for. Production is deliberately unaffected by that rule — an ordinary render
 * happily follows a floating latest, since a portrait that came out well is
 * still a portrait, whereas evidence rendered against an unknown version is not
 * evidence.
 */
export async function runControlProbe(row: ImageLabExperimentRow, sink?: DiagnosticSink): Promise<ImageLabRunPayload> {
  const inputs = storedInputs(row, sink);
  if (inputs.length === 0) {
    return await settleFailed(row, labFailure("input_missing"), "the experiment records no ordered inputs", sink);
  }

  const resolved = await resolvePinnedLabModel(row.modelSlug, "a probe", sink, row);
  if (!resolved.ok) {
    return await settleFailed(row, resolved.code, resolved.message, sink);
  }
  const { model, versionId } = resolved;

  // Capacity is refused, never TRIMMED. `runRegistryImageModel` fits an overlong
  // reference list to the model's arity, so an experiment ordering more images
  // than the version accepts would render happily while its record claimed a
  // control was sent that the provider never received — the one failure mode a
  // bench cannot survive, since the verdict would be about an image nobody saw.
  const capacity = referenceCapacity(model);
  if (inputs.length > capacity.max) {
    return await settleFailed(
      row,
      labFailure("capacity_exceeded"),
      `${model.slug} accepts ${String(capacity.max)} reference image(s); this experiment orders ${String(inputs.length)}`,
      sink,
      { columns: { requestedVersionId: versionId } },
    );
  }

  const read = await readOrderedInputBytes(inputs, row.ownerId);
  if (!read.ok) {
    return await settleFailed(row, labFailure("input_missing"), read.message, sink, {
      columns: { requestedVersionId: versionId },
    });
  }
  const references = read.ordered.map((entry) => entry.buffer);

  const controlRefusal = await checkControlBinding(row, inputs, sink);
  if (controlRefusal) {
    return await settleFailed(row, labFailure(controlRefusal.code), controlRefusal.message, sink, {
      columns: { requestedVersionId: versionId },
    });
  }

  // The admin's instruction VERBATIM. The numbered-role template is pre-filled
  // in the UI, where the admin can read and edit it, never assembled silently
  // here — a probe whose prompt the runner rewrote would be evidence about the
  // runner.
  const finalPrompt = row.instruction;
  const settings = storedSettings(row, sink);
  // A probe renders a BARE model: no task profile resolves here, so the reviewed
  // settings this model runs with in production have to be STATED rather than
  // inherited from the row. They go UNDER the admin's own values on both
  // channels — the same precedence a profile's defaults have against a request —
  // so the probe still answers the admin's question while sending what
  // production sends. An unreviewed model contributes nothing.
  //
  // A plain spread is safe for the stored controls: they are parsed from the
  // row's jsonb, so a key present with an explicit `undefined` (which would read
  // as "absent" to the mapper while erasing the reviewed value here) cannot
  // occur.
  const reviewed = reviewedImageProfileControls(baseImageModelSlug(model.slug));
  const mapped = mapImageRenderControls({
    controls: {
      ...(reviewed?.controlDefaults ?? {}),
      ...settings.controls,
      // The reviewed `resolution` is deliberately NOT spread. It is the profile
      // vocabulary's GATE for a width/height pair rather than a value anything
      // sends, and `compileProfileRenderPlan` is what reads it — withholding it
      // from the mapper on a size-mode model, and gating the pair on it
      // everywhere else. This path has no compile step to do either, so handing
      // the tier to the mapper would post it through a binding the render path
      // withholds. The reviewed PAIR still travels; only the admin's own tier
      // does.
      resolution: settings.controls.resolution,
    },
    capabilities: model.advancedCapabilities,
  });
  if (mapped.dropped.length > 0) {
    sink?.push(
      diag("info", "image_lab.controls_dropped", "some normalized controls have no binding on this version", {
        context: { experimentId: row.id, slug: model.slug, dropped: mapped.dropped },
      }),
    );
  }
  // The raw provider-shaped bag merges LAST, per the contract's own layering:
  // it is the escape hatch the lab needs and production does not, and settling
  // whether a model honours an undocumented input cannot be asked through a
  // vocabulary that predates the answer. The reviewed raw settings sit between
  // the mapped controls and that bag, exactly where a profile's own
  // `providerOverrides` sit at the compile step.
  const controlInput = { ...mapped.input, ...(reviewed?.providerOverrides ?? {}), ...settings.controlInput };

  await db()
    .update(imageLabExperiments)
    .set({ requestedVersionId: versionId, finalPrompt })
    .where(and(eq(imageLabExperiments.id, row.id), eq(imageLabExperiments.ownerId, row.ownerId)));

  // A probe always carries at least one input (refused above when it does
  // not), so on a model whose edit derives its output shape from the
  // reference (`imageModelEditSizesFromReference`, today Civitai Qwen Image
  // 2.1 — docs/images/providers/shape.md §An edit sized from its own
  // reference) this IS always an edit. The direct mode bypasses
  // `renderWithModel`/`chooseDimensions` entirely by design (the probe sends
  // an ordered reference list and a payload it built itself, never a compiled
  // plan), so it has to make the same call inline: send no aspect at all
  // rather than the lane's own picked member, which its edit workflow would
  // refuse outright. The probe also has no local-crop step, unlike the render
  // path, so the request this records is the honest one — no shape asked
  // for — rather than a target silently abandoned after being claimed.
  const probeAspect =
    imageModelEditSizesFromReference(model) && references.length > 0 ? null : chooseAspect(model).value;
  const rendered = await labRenderer()(
    {
      mode: "direct",
      runId: row.id,
      model,
      prompt: finalPrompt,
      references,
      controlInput,
      aspect: probeAspect,
      versionId,
    },
    sink,
  );
  return await storeLabRender(row, rendered, {
    finalPrompt,
    sourceImageId: inputs[0]?.imageId,
    columns: { requestedVersionId: versionId },
    sink,
  });
}

// --- controlled recipes ----------------------------------------------------

/**
 * A controlled run: the render-intent path, wearing a pinned version and a
 * code-defined recipe profile (`imageLabRecipeProfile`).
 *
 * The probe dispatches a raw pinned request. This runner dispatches a prepared
 * profile plan because its question is different. A probe asks
 * "does the model obey a control at all?", answered best by handing the
 * provider an exact ordered list. A controlled experiment asks "does the
 * control still hold when the request is production-shaped?" — policy-driven
 * selection, compose-strategy wording, capacity handled the way a lane handles
 * it. Running that any other way would prove something production never does.
 *
 * Two consequences of that choice are deliberate:
 *
 * - Capacity TRIMS here instead of refusing; `capacity_exceeded` stays a probe
 *   code. The intent path fits an overlong list exactly as every lane does,
 *   and the run stays honest because what went and what did not is recorded on
 *   the row as its `outcome` — the record keeps the render honest, where the
 *   probe needed a refusal.
 * - The raw `controlInput` bag is REFUSED (`settings_unsupported`), never
 *   merged and never silently stripped. It is a probe tool; production has no
 *   raw bag, so a run carrying one would not be the production-shaped evidence
 *   this kind exists to produce — and stripping it would render something
 *   other than what the admin recorded.
 *
 * The Stage 0 fixture gates are reused unchanged (`checkControlBinding`): a
 * controlled run still declares its control, sends it exactly once under a
 * control role, and refuses an unreviewed fixture or the fixture's own source
 * render — all before any spend.
 */
export async function runControlled(
  row: ImageLabExperimentRow,
  kind: ImageLabControlledKind,
  sink?: DiagnosticSink,
): Promise<ImageLabRunPayload> {
  const inputs = storedInputs(row, sink);
  if (inputs.length === 0) {
    return await settleFailed(row, labFailure("input_missing"), "the experiment records no ordered inputs", sink);
  }
  const controlKind = row.controlKind;
  if (controlKind === null) {
    return await settleFailed(
      row,
      labFailure("control_invalid"),
      "a controlled experiment records the control kind it runs",
      sink,
    );
  }

  const resolved = await resolvePinnedLabModel(row.modelSlug, "a controlled experiment", sink, row);
  if (!resolved.ok) {
    return await settleFailed(row, resolved.code, resolved.message, sink);
  }
  const { model, versionId } = resolved;
  // Recorded on every settle from here on: the pin and the model are resolved
  // facts about this run whether or not it reaches the provider.
  const columns = { requestedVersionId: versionId, modelSlug: model.slug };

  const controlRefusal = await checkControlBinding(row, inputs, sink);
  if (controlRefusal) {
    return await settleFailed(row, labFailure(controlRefusal.code), controlRefusal.message, sink, { columns });
  }

  const settings = storedSettings(row, sink);
  if (carriesRawProviderBag(settings)) {
    return await settleFailed(row, labFailure("settings_unsupported"), RAW_BAG_REFUSAL, sink, { columns });
  }

  const read = await readOrderedInputBytes(inputs, row.ownerId);
  if (!read.ok) {
    return await settleFailed(row, labFailure("input_missing"), read.message, sink, { columns });
  }
  // Identity and the declared control are REQUIRED so the plan refuses rather
  // than renders when either is pushed out; everything else may be trimmed and
  // recorded. No priority — the recipe's roleOrder and the admin's own order
  // decide, and a second ranking would let the two disagree.
  const references: ImageRenderReference[] = read.ordered.map(({ input, buffer }) => ({
    role: input.role,
    buffer,
    sourceImageId: input.imageId,
    required: input.role === "identity" || input.imageId === row.controlImageId,
  }));

  // A code-defined recipe states the lane's shape, never a model's reviewed
  // settings — so it is seeded with them here, for the reason the whole kind
  // exists: evidence gathered under a configuration production does not run is
  // evidence about nothing. The recipe's own values win, and an unreviewed model
  // is left exactly as the recipe wrote it.
  const recipe = imageLabRecipeProfile(kind, controlKind, model.id);
  return await runRecipeIntent(row, {
    model,
    versionId,
    recipeProfile: { ...recipe, ...withReviewedProfileDefaults(model, recipe) },
    references,
    prompt: row.instruction,
    controls: settings.controls,
    columns,
    provenanceRole: "identity",
    fallbackSourceImageId: inputs[0]?.imageId,
    sink,
  });
}
