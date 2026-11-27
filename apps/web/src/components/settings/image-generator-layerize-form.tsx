"use client";

import { useId, useState } from "react";
import { LAYERIZE_DEFAULT_OUTPUTS, LAYERIZE_MAX_OUTPUTS, LAYERIZE_MIN_OUTPUTS } from "@vesper/image-system/layerize";
import { imageGeneratorLayerizeRequestSchema } from "@/contracts/images/image-generator-layerize";
import { imageGeneratorApi, imageUrl } from "@/lib/client/api";
import { Button } from "@/components/ui/button";
import { Field } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { useToast } from "@/components/ui/toast";
import { imageGeneratorLayerizeModelLabel } from "./image-generator-copy";
import { OwnedImagePicker } from "./owned-image-picker";

export function ImageGeneratorLayerizeForm({
  deletedImageIds,
  onCreated,
}: {
  deletedImageIds: ReadonlySet<string>;
  onCreated: (runId: string) => void;
}) {
  const toast = useToast();
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [prompt, setPrompt] = useState("");
  const [maxOutputs, setMaxOutputs] = useState(String(LAYERIZE_DEFAULT_OUTPUTS));
  const [submitting, setSubmitting] = useState(false);
  const pickerId = useId();
  const pickerButtonId = `${pickerId}-button`;
  const sourceImageId = selectedId !== null && !deletedImageIds.has(selectedId) ? selectedId : null;

  const submit = async () => {
    if (sourceImageId === null || submitting) return;
    const parsed = imageGeneratorLayerizeRequestSchema.safeParse({
      sourceImageId,
      prompt: prompt.trim() || undefined,
      maxOutputs: Number(maxOutputs),
    });
    if (!parsed.success) {
      toast.push({ title: "Check the Layerize request", description: parsed.error.issues[0]?.message, tone: "error" });
      return;
    }

    setSubmitting(true);
    const result = await imageGeneratorApi.runs.layerize(parsed.data);
    setSubmitting(false);
    if (!result.ok) {
      toast.push({ title: "Couldn’t start Layerize", description: result.error.message, tone: "error" });
      return;
    }
    toast.push({ title: "Layerize run queued", tone: "success" });
    onCreated(result.data.run.id);
  };

  return (
    <section className="rounded-card border border-ink-600 bg-ink-850 p-5">
      <h2 className="prose-display text-lg">Split into layers</h2>
      <p className="mt-1 mb-4 text-sm text-paper-400">
        {imageGeneratorLayerizeModelLabel} returns a base image and separate layers from one source image.
      </p>
      <form onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}>
        <fieldset disabled={submitting} className="flex min-w-0 flex-col gap-4">
          <div>
            <h3 className="mb-2 text-sm font-medium text-paper-300">Source image</h3>
            <div className="flex flex-wrap items-center gap-2">
              {sourceImageId !== null ? (
                // eslint-disable-next-line @next/next/no-img-element -- owner-authorized asset preview
                <img alt="Selected source" src={imageUrl(sourceImageId)} className="size-16 rounded-card bg-ink-950 object-contain" />
              ) : null}
              <Button
                id={pickerButtonId}
                size="sm"
                aria-expanded={pickerOpen}
                aria-controls={pickerId}
                onClick={() => setPickerOpen((open) => !open)}
              >
                {pickerOpen ? "Close picker" : sourceImageId === null ? "Choose image" : "Change image"}
              </Button>
              {sourceImageId !== null ? (
                <Button size="sm" variant="quiet" onClick={() => {
                  document.getElementById(pickerButtonId)?.focus();
                  setSelectedId(null);
                }}>
                  Clear image
                </Button>
              ) : null}
            </div>
            <div id={pickerId} className="mt-3" hidden={!pickerOpen}>
              {pickerOpen ? (
                <OwnedImagePicker
                  label="Owned images"
                  value={sourceImageId}
                  allowAdminFiles={false}
                  onChange={(imageId) => {
                    setSelectedId(imageId);
                    if (imageId !== null) {
                      document.getElementById(pickerButtonId)?.focus();
                      setPickerOpen(false);
                    }
                  }}
                />
              ) : null}
            </div>
          </div>

          <Field label="Prompt (optional)" hint="Describe the objects or parts you want as separate layers.">
            {(id) => <Textarea id={id} rows={2} value={prompt} onChange={(event) => setPrompt(event.target.value)} />}
          </Field>

          <Field
            label="Maximum output files"
            hint={`${String(LAYERIZE_MIN_OUTPUTS)}–${String(LAYERIZE_MAX_OUTPUTS)} files, including the base image. This limit counts against your daily render budget. Wiro charges for the source image and each returned image file.`}
          >
            {(id) => (
              <Input
                id={id}
                className="max-w-36"
                type="number"
                min={LAYERIZE_MIN_OUTPUTS}
                max={LAYERIZE_MAX_OUTPUTS}
                value={maxOutputs}
                onChange={(event) => setMaxOutputs(event.target.value)}
                required
              />
            )}
          </Field>

          <div>
            <Button type="submit" variant="primary" busy={submitting} disabled={sourceImageId === null}>
              Create layers
            </Button>
          </div>
        </fieldset>
      </form>
    </section>
  );
}
