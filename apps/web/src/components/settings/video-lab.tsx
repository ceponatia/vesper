"use client";

import { useRef, useState } from "react";
import { IMAGE_REFERENCE_MAX_SOURCE_BYTES } from "@/contracts/images/image-generator-upload";
import type { VideoHistoryEntry } from "@/contracts/images/runpod";
import {
  videoCatalog, videoFrameCount, videoRoleLabels, videoSizeFor, videoSubmission,
  type VideoRole, type VideoSettings, type VideoSource,
} from "@/contracts/images/video-lab";
import { useAsyncData } from "@/components/hooks/use-async";
import { Button } from "@/components/ui/button";
import { ErrorState } from "@/components/ui/error-state";
import { Field } from "@/components/ui/field";
import { ImageLightbox } from "@/components/ui/image-lightbox";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { Textarea } from "@/components/ui/textarea";
import { adminFilesApi, imageUrl } from "@/lib/client/api";
import { runpodApi } from "@/lib/client/api/runpod";
import { OwnedImagePicker } from "./owned-image-picker";

const panel = "space-y-3 rounded-card border border-ink-600 bg-ink-850 p-5";
const firstRecipe = "ltx-animate-still-v1";
const defaultDraft: VideoSettings = { recipe: firstRecipe, media: {}, seconds: 3, size: "landscape", prompt: "" };
const fileTypes = ".png,.jpg,.jpeg,.webp,.avif";

function VideoFrame({ role, source, onChange }: {
  role: VideoRole;
  source?: VideoSource;
  onChange: (source?: VideoSource) => void;
}) {
  const [choosing, setChoosing] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [failure, setFailure] = useState("");
  const label = videoRoleLabels[role];

  async function upload(file: File) {
    setFailure("");
    const ext = /\.(png|jpe?g|webp|avif)$/i.exec(file.name)?.[1];
    if (!ext || file.size > IMAGE_REFERENCE_MAX_SOURCE_BYTES) {
      setFailure("Choose a PNG, JPEG, WebP, or AVIF no larger than 4 MiB.");
      return;
    }
    onChange();
    setUploading(true);
    try {
      const result = await adminFilesApi.upload({
        path: "", file: new File([file], `runpod-reference-${crypto.randomUUID()}.${ext}`),
      });
      if (!result.ok) setFailure(result.error.message);
      else {
        onChange({ kind: "file", path: result.data.entry.path });
        setChoosing(false);
      }
    } catch {
      setFailure("Couldn’t upload this frame. Try again.");
    } finally {
      setUploading(false);
    }
  }

  return (
    <div className="space-y-2 rounded-card border border-ink-700 p-3">
      <h3 className="text-sm font-medium">{label}</h3>
      {source ? (
        <div className="flex items-center gap-2">
          {/* eslint-disable-next-line @next/next/no-img-element -- private preview endpoint */}
          <img key={source.kind === "file" ? source.path : source.id}
            src={source.kind === "file" ? adminFilesApi.previewUrl(source.path) : imageUrl(source.id)}
            alt={label} className="h-16 rounded bg-ink-950 object-contain" />
          <Button size="sm" onClick={() => onChange()} disabled={uploading}>Clear {label.toLowerCase()}</Button>
        </div>
      ) : null}
      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" onClick={() => setChoosing((previous) => !previous)} aria-expanded={choosing} disabled={uploading}>
          {choosing ? "Close picker" : "Choose existing image"}
        </Button>
        <label className="text-xs text-paper-300">
          Upload {label.toLowerCase()}
          <input className="block" type="file" accept={fileTypes} disabled={uploading} onChange={(event) => {
            const file = event.target.files?.item(0);
            event.target.value = "";
            if (file) void upload(file);
          }} />
        </label>
      </div>
      {uploading ? <p role="status" className="text-xs">Uploading frame…</p> : null}
      {failure ? <p role="alert" className="text-xs text-danger-300">{failure}</p> : null}
      {choosing ? <OwnedImagePicker label={`Choose ${label.toLowerCase()}`} value={source?.kind === "image" ? source.id : null}
        onChange={(id) => { onChange(id ? { kind: "image", id } : undefined); setChoosing(false); }} /> : null}
    </div>
  );
}

function ClipHistory({ refreshKey, onReuse, disabled }: {
  refreshKey: string;
  onReuse: (settings: VideoSettings) => void;
  disabled: boolean;
}) {
  const first = useAsyncData(() => runpodApi.videoHistory(), [refreshKey]);
  const [extra, setExtra] = useState<VideoHistoryEntry[]>([]);
  const [next, setNext] = useState<string | null | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [recovering, setRecovering] = useState<string | null>(null);
  const [notice, setNotice] = useState("");
  const [preview, setPreview] = useState<VideoHistoryEntry | null>(null);
  const listed = [...(first.data?.clips ?? []), ...extra];
  const clips = [...new Map(listed.map((clip) => [clip.id, clip])).values()];
  const cursor = next === undefined ? first.data?.nextCursor : next;

  async function loadMore() {
    if (!cursor || busy) return;
    setNotice("");
    setBusy(true);
    try {
      const result = await runpodApi.videoHistory(cursor);
      if (result.ok) {
        setExtra((rows) => [...(first.data?.clips ?? []), ...rows, ...result.data.clips]);
        setNext(result.data.nextCursor);
      } else setNotice(result.error.message);
    } catch {
      setNotice("Couldn’t load earlier clips.");
    } finally {
      setBusy(false);
    }
  }

  async function recover(id: string) {
    setNotice("");
    setRecovering(id);
    try {
      const result = await runpodApi.recoverVideo(id);
      if (result.ok) first.reload({ silent: true });
      else setNotice(result.error.message);
    } catch {
      setNotice("Recovery could not be confirmed. Try saving this run again without rendering.");
    } finally {
      setRecovering(null);
    }
  }

  return (
    <section className={panel} aria-label="Clip history">
      <h2 className="font-medium">Clip history</h2>
      {first.error ? <ErrorState error={first.error} onRetry={() => first.reload()} /> : null}
      {first.loading && !first.data ? <Skeleton className="h-24 w-full" /> : null}
      {!first.loading && !first.error && !clips.length ? <p className="text-sm text-paper-400">No saved clips yet.</p> : null}
      {clips.length ? (
        <ul className="space-y-2">
          {clips.map((clip) => {
            const { settings, metrics } = clip;
            const label = videoCatalog.recipes.find((recipe) => recipe.id === settings.recipe)?.label ?? settings.recipe;
            const video = metrics.video;
            return (
              <li key={clip.id} className="space-y-2 rounded-md border border-ink-700 p-3">
                <p className="line-clamp-2 text-sm">{settings.prompt}</p>
                <p className="text-xs text-paper-400">
                  {label}{video ? ` · ${(video.frames / video.fps).toFixed(2)}s · ${video.width} × ${video.height}` : ""}
                  {" · "}<time dateTime={clip.savedAt}>{new Date(clip.savedAt).toLocaleString()}</time>
                </p>
                <div className="flex flex-wrap items-center gap-2">
                  <Button size="sm" onClick={() => setPreview(clip)}>Play</Button>
                  <Button size="sm" disabled={disabled || !videoSubmission.safeParse(settings).success} onClick={() => onReuse(settings)}>
                    Reuse settings
                  </Button>
                  <a className="text-xs underline underline-offset-4" href={adminFilesApi.downloadUrl(clip.outputPath)}>Download MP4</a>
                </div>
              </li>
            );
          })}
        </ul>
      ) : null}
      {first.data?.pending.length ? (
        <div className="space-y-2">
          <h3 className="text-sm font-medium">Runs not saved</h3>
          {first.data.pending.map((run) => (
            <div key={run.id} className="flex items-center justify-between gap-3">
              <p className="line-clamp-1 text-sm">{run.prompt}</p>
              <Button size="sm" busy={recovering === run.id} disabled={recovering !== null}
                onClick={() => void recover(run.id)}>Recover clip</Button>
            </div>
          ))}
        </div>
      ) : null}
      {notice ? <p role="alert" className="text-xs text-danger-300">{notice}</p> : null}
      {cursor ? <Button size="sm" busy={busy} onClick={() => void loadMore()}>Load earlier clips</Button> : null}
      {preview ? (
        <ImageLightbox open imageId={null} viewKey={preview.id} alt="Generated clip" media="video"
          src={adminFilesApi.previewUrl(preview.outputPath)} onClose={() => setPreview(null)} />
      ) : null}
    </section>
  );
}

export function VideoLab({ ready, disabled, spoolReady, knownRecipes, refreshKey, onGenerate }: {
  ready: boolean;
  disabled: boolean;
  spoolReady: boolean;
  knownRecipes?: readonly string[];
  refreshKey: string;
  onGenerate: (settings: VideoSettings) => void;
}) {
  const [draft, setDraft] = useState(defaultDraft);
  const [seed, setSeed] = useState("");
  const promptInput = useRef<HTMLTextAreaElement>(null);
  const recipe = videoCatalog.recipes.find((row) => row.id === draft.recipe);
  const sizes = videoCatalog.durations.find((row) => row.seconds === draft.seconds)?.sizes ?? [];
  const size = videoSizeFor(draft.seconds, draft.size);
  const known = knownRecipes?.includes(draft.recipe) ?? false;
  const settings = videoSubmission.safeParse({ ...draft, seed: seed === "" ? undefined : Number(seed) });
  const frames = videoFrameCount(draft.seconds);

  function changeRecipe(id: string) {
    const next = videoCatalog.recipes.find((row) => row.id === id);
    if (!next) return;
    const media = Object.fromEntries(Object.entries(draft.media).filter(([role]) => next.roles.some((key) => key === role)));
    setDraft({ ...draft, recipe: id, media, seconds: next.seconds.includes(draft.seconds) ? draft.seconds : next.seconds[0] ?? 3 });
  }

  return (
    <div className="mt-5 space-y-5">
      <form className={panel} aria-label="Video Lab" onSubmit={(event) => {
        event.preventDefault();
        if (ready && known && spoolReady && !disabled && settings.success) onGenerate(settings.data);
      }}>
        <h2 className="prose-display text-xl">Video Lab</h2>
        <fieldset className="space-y-3" disabled={disabled}>
          <Field label="Recipe" hint={recipe?.description}>
            {(id) => <Select id={id} value={draft.recipe} onChange={(event) => changeRecipe(event.target.value)}>
              {videoCatalog.recipes.map((item) => <option key={item.id} value={item.id}>{item.label}</option>)}
            </Select>}
          </Field>
          <Field label="Prompt">
            {(id) => <Textarea ref={promptInput} id={id} value={draft.prompt} maxLength={2000} required
              onChange={(event) => setDraft({ ...draft, prompt: event.target.value })} />}
          </Field>
          <div className="grid gap-3 sm:grid-cols-3">
            <Field label="Duration">
              {(id) => <Select id={id} value={draft.seconds}
                onChange={(event) => {
                  const seconds = Number(event.target.value);
                  const choices = videoCatalog.durations.find((row) => row.seconds === seconds)?.sizes;
                  const nextSize = videoSizeFor(seconds, draft.size) ?? choices?.[0];
                  if (nextSize) setDraft({ ...draft, seconds, size: nextSize.id });
                }}>
                {recipe?.seconds.map((seconds) => <option key={seconds} value={seconds}>{seconds} seconds</option>)}
              </Select>}
            </Field>
            <Field label="Frame size">
              {(id) => <Select id={id} value={draft.size} onChange={(event) => setDraft({ ...draft, size: event.target.value })}>
                {sizes.map((option) => (
                  <option key={option.id} value={option.id}>{option.label} · {option.width} × {option.height}</option>
                ))}
              </Select>}
            </Field>
            <Field label="Seed">
              {(id) => <Input id={id} type="number" min={0} max={2 ** 48 - 1} step={1} placeholder="Random"
                value={seed} onChange={(event) => setSeed(event.target.value)} />}
            </Field>
          </div>
          {size ? <p className="text-xs text-paper-400">
            {frames} frames at {videoCatalog.fps} fps ({(frames / videoCatalog.fps).toFixed(2)}s).
            {recipe?.roles.length ? " Frames are center-cropped to fit." : ""}
            {draft.seconds === 5 ? " Five-second clips use smaller sizes to limit GPU memory." : ""}
          </p> : null}
          {recipe?.roles.map((role) => <VideoFrame key={role} role={role} source={draft.media[role]}
            onChange={(source) => setDraft((current) => {
              if (!videoCatalog.recipes.find((row) => row.id === current.recipe)?.roles.includes(role)) return current;
              const media = { ...current.media };
              if (source) media[role] = source;
              else delete media[role];
              return { ...current, media };
            })} />)}
          {!ready ? <p className="text-sm text-paper-400">Start a Video GPU session and wait for Ready to render.</p>
            : !known ? <p className="text-sm text-paper-400">This worker does not have this recipe.</p> : null}
          {!spoolReady ? <p className="text-sm text-paper-400">Private video recovery storage must be configured before rendering.</p> : null}
          <Button type="submit" variant="primary" disabled={!ready || !known || !spoolReady || disabled || !settings.success}>
            Generate video
          </Button>
        </fieldset>
      </form>
      <ClipHistory refreshKey={refreshKey} disabled={disabled} onReuse={(settings) => {
        setDraft(settings);
        setSeed(settings.seed === undefined ? "" : String(settings.seed));
        promptInput.current?.focus();
      }} />
    </div>
  );
}
