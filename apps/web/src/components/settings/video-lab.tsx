"use client";

import { useEffect, useRef, useState } from "react";
import { IMAGE_REFERENCE_MAX_SOURCE_BYTES } from "@/contracts/images/image-generator-upload";
import type { VideoHistoryEntry } from "@/contracts/images/runpod";
import {
  hostedVideo, hostedVideoDraft, videoCatalog, videoRoleLabels,
  type HostedVideoDraft, type HostedVideoRun, type VideoRole, type VideoSettings, type VideoSource,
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
import { videoLabApi } from "@/lib/client/api/video-lab";
import { PageContainer } from "@/components/shell/app-shell";
import { OwnedImagePicker } from "./owned-image-picker";

const panel = "space-y-3 rounded-card border border-ink-600 bg-ink-850 p-5";
const defaultDraft: HostedVideoDraft = { recipe: "pixverse-start-v1", media: {}, seconds: 5, size: "540p", prompt: "", audio: false };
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
        path: "", file: new File([file], `video-reference-${crypto.randomUUID()}.${ext}`),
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

function LegacyClipHistory({ onReuse, disabled }: {
  onReuse: (settings: VideoSettings) => void;
  disabled: boolean;
}) {
  const first = useAsyncData(() => videoLabApi.history(), []);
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
      const result = await videoLabApi.history(cursor);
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
      const result = await videoLabApi.recoverLegacy(id);
      if (result.ok) first.reload({ silent: true });
      else setNotice(result.error.message);
    } catch {
      setNotice("Recovery could not be confirmed. Try saving this run again without rendering.");
    } finally {
      setRecovering(null);
    }
  }

  return (
    <section className={panel} aria-label="Previous Runpod clips">
      <h2 className="font-medium">Previous Runpod clips</h2>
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
                  {"Runpod · "}{label}{video ? ` · ${(video.frames / video.fps).toFixed(2)}s · ${video.width} × ${video.height}` : ""}
                  {" · "}<time dateTime={clip.savedAt}>{new Date(clip.savedAt).toLocaleString()}</time>
                </p>
                <div className="flex flex-wrap items-center gap-2">
                  <Button size="sm" onClick={() => setPreview(clip)}>Play</Button>
                  <Button size="sm" disabled={disabled} onClick={() => onReuse(settings)}>
                    Reuse prompt and frames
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
              {run.recoverable ? <Button size="sm" busy={recovering === run.id} disabled={recovering !== null}
                onClick={() => void recover(run.id)}>Recover clip</Button> : <span className="text-xs text-paper-400">Interrupted · recovery unavailable</span>}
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

const statuses: Record<HostedVideoRun["status"], string> = {
  submitting: "Waiting for submission receipt", pending: "Generating", submission_unknown: "Submission not confirmed",
  failed: "Failed", saved: "Saved",
};

export function VideoLab() {
  const [draft, setDraft] = useState(defaultDraft);
  const [seed, setSeed] = useState("");
  const [waiting, setWaiting] = useState<string | null>(null);
  const [unconfirmed, setUnconfirmed] = useState<{ id: string; settings: HostedVideoDraft } | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [changed, setChanged] = useState<Record<string, HostedVideoRun>>({});
  const [extra, setExtra] = useState<HostedVideoRun[]>([]);
  const [next, setNext] = useState<string | null | undefined>(undefined);
  const [preview, setPreview] = useState<HostedVideoRun | null>(null);
  const action = useRef(false);
  const promptInput = useRef<HTMLTextAreaElement>(null);
  const { data, error, loading, reload } = useAsyncData(() => videoLabApi.list(), []);
  const recipe = hostedVideo.recipes.find((row) => row.id === draft.recipe);
  const settings = hostedVideoDraft.safeParse({ ...draft, seed: seed === "" ? undefined : Number(seed) });
  const runList = Object.values({
    ...Object.fromEntries([...(data?.runs ?? []), ...extra].map((run) => [run.id, run])),
    ...changed,
  }).sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));
  const cursor = next === undefined ? data?.nextCursor : next;
  const path = (id: string) => `video-${id}.mp4`;

  useEffect(() => {
    if (!waiting) return;
    let cancelled = false;
    let timer: number | undefined;
    const deadline = Date.now() + 12 * 60_000;
    async function check(id: string) {
      const result = await videoLabApi.refresh(id);
      if (cancelled) return;
      if (!result.ok) {
        setNotice(result.error.message);
        setWaiting(null);
        return;
      }
      const { run } = result.data;
      setChanged((items) => ({ ...items, [id]: run }));
      if (run.status === "pending" && !run.message && Date.now() < deadline) {
        timer = window.setTimeout(() => { void check(id); }, 5_000);
      } else {
        setWaiting(null);
      }
    }
    timer = window.setTimeout(() => { void check(waiting); }, 5_000);
    return () => { cancelled = true; window.clearTimeout(timer); };
  }, [waiting]);

  async function start(value: HostedVideoDraft, id: string = crypto.randomUUID()) {
    if (action.current || waiting) return;
    action.current = true;
    setBusy(true);
    setNotice("");
    try {
      const result = await videoLabApi.submit(id, value);
      if (!result.ok) {
        const uncertain = result.error.status === 0 || result.error.status >= 500 || result.error.code === "client.response_shape";
        setUnconfirmed(uncertain ? { id, settings: value } : null);
        setNotice(uncertain ? "Submission could not be confirmed. Check the same run before starting another." : result.error.message);
        reload({ silent: true });
        return;
      }
      setUnconfirmed(null);
      setChanged((items) => ({ ...items, [id]: result.data.run }));
      if (result.data.run.status === "pending") setWaiting(id);
    } finally {
      setBusy(false);
      action.current = false;
    }
  }

  async function refresh(id: string) {
    if (action.current || waiting) return;
    action.current = true;
    setBusy(true);
    setNotice("");
    try {
      const result = await videoLabApi.refresh(id);
      if (result.ok) {
        setChanged((items) => ({ ...items, [id]: result.data.run }));
        if (result.data.run.status === "pending" && !result.data.run.message) setWaiting(id);
      } else setNotice(result.error.message);
    } finally {
      setBusy(false);
      action.current = false;
    }
  }

  async function loadMore() {
    if (!cursor || action.current) return;
    action.current = true;
    setBusy(true);
    try {
      const result = await videoLabApi.list(cursor);
      if (!result.ok) setNotice(result.error.message);
      else {
        setExtra((rows) => [...rows, ...result.data.runs]);
        setNext(result.data.nextCursor);
      }
    } finally {
      action.current = false;
      setBusy(false);
    }
  }

  function changeRecipe(id: string) {
    const nextRecipe = hostedVideo.recipes.find((option) => option.id === id);
    if (!nextRecipe) return;
    const media = Object.fromEntries(Object.entries(draft.media).filter(([role]) => nextRecipe.roles.some((key) => key === role)));
    setDraft({ ...draft, recipe: id, media, ratio: nextRecipe.roles.length ? undefined : "16:9" });
  }

  return (
    <PageContainer>
      <h1 className="mb-5 prose-display text-2xl">Video Lab</h1>
      <div className="space-y-5">
        {error ? <ErrorState error={error} onRetry={() => reload()} /> : null}
        <form className={panel} aria-label="Video composer" onSubmit={(event) => {
          event.preventDefault();
          if (data?.available && !unconfirmed && settings.success) void start(settings.data);
        }}>
          <h2 className="font-medium">Compose a video</h2>
          <fieldset className="space-y-3" disabled={busy || waiting !== null}>
            <Field label="Recipe">
              {(id) => <Select id={id} value={draft.recipe} onChange={(event) => changeRecipe(event.target.value)}>
                {hostedVideo.recipes.map((item) => <option key={item.id} value={item.id}>{item.label}</option>)}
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
                    const seconds = hostedVideo.durations.find((value) => String(value) === event.target.value);
                    if (seconds) setDraft({ ...draft, seconds });
                  }}>
                  {hostedVideo.durations.map((seconds) => <option key={seconds} value={seconds}>{seconds} seconds</option>)}
                </Select>}
              </Field>
              <Field label="Resolution">
                {(id) => <Select id={id} value={draft.size} onChange={(event) => {
                  const size = hostedVideo.qualities.find((item) => item === event.target.value);
                  if (size) setDraft({ ...draft, size });
                }}>
                  {hostedVideo.qualities.map((quality) => <option key={quality} value={quality}>{quality}</option>)}
                </Select>}
              </Field>
              <Field label="Seed">
                {(id) => <Input id={id} type="number" min={0} max={2147483647} step={1} placeholder="Random"
                  value={seed} onChange={(event) => setSeed(event.target.value)} />}
              </Field>
            </div>
            {!recipe?.roles.length ? (
              <Field label="Aspect ratio">
                {(id) => <Select id={id} value={draft.ratio} onChange={(event) => {
                  const ratio = hostedVideo.ratios.find((item) => item === event.target.value);
                  if (ratio) setDraft({ ...draft, ratio });
                }}>
                  {hostedVideo.ratios.map((ratio) => <option key={ratio} value={ratio}>{ratio}</option>)}
                </Select>}
              </Field>
            ) : <p className="text-xs text-paper-400">The first frame sets the aspect ratio.</p>}
            <label className="flex items-center gap-2 text-sm">
              <input type="checkbox" checked={draft.audio} onChange={(event) => setDraft({ ...draft, audio: event.target.checked })} />
              Generate audio (may cost more)
            </label>
            {recipe?.roles.map((role) => <VideoFrame key={role} role={role} source={draft.media[role]}
              onChange={(source) => setDraft((current) => {
                if (!hostedVideo.recipes.find((row) => row.id === current.recipe)?.roles.includes(role)) return current;
                const media = { ...current.media };
                if (source) media[role] = source;
                else delete media[role];
                return { ...current, media };
              })} />)}
            {data && !data.available ? <p className="text-sm text-paper-400">Hosted video is not configured.</p> : null}
            <Button type="submit" variant="primary" disabled={!data?.available || !settings.success || !!unconfirmed}>
              Generate video
            </Button>
          </fieldset>
          {unconfirmed ? <Button size="sm" disabled={busy} onClick={() => void start(unconfirmed.settings, unconfirmed.id)}>Check the same submission</Button> : null}
          {waiting ? <p role="status" className="text-sm">Waiting for the existing render. You can return to it in history.</p> : null}
          {notice ? <p role="alert" className="text-sm text-danger-300">{notice}</p> : null}
        </form>

        <section className={panel} aria-label="Hosted clip history">
          <h2 className="font-medium">Hosted clip history</h2>
          {loading && !data ? <Skeleton className="h-24 w-full" /> : null}
          {data && !runList.length ? <p className="text-sm text-paper-400">No hosted video runs yet.</p> : null}
          <ul className="space-y-2">
            {runList.map((run) => (
              <li key={run.id} className="space-y-2 rounded-md border border-ink-700 p-3">
                <p className="line-clamp-2 text-sm">{run.settings.prompt}</p>
                <p className="text-xs text-paper-400">
                  {run.provider} · {run.model} · {run.settings.seconds}s requested · {statuses[run.status]} ·{" "}
                  <time dateTime={run.createdAt}>{new Date(run.createdAt).toLocaleString()}</time>
                </p>
                {run.message ? <p className="text-sm text-paper-400">{run.message}</p> : null}
                <div className="flex flex-wrap items-center gap-2">
                  {run.status === "saved" ? <>
                    <Button size="sm" onClick={() => setPreview(run)}>Play</Button>
                    <a className="text-xs underline underline-offset-4" href={adminFilesApi.downloadUrl(path(run.id))}>Download MP4</a>
                    {run.cleanup === "pending" ? <Button size="sm" disabled={busy || !!waiting}
                      onClick={() => void refresh(run.id)}>Retry provider cleanup</Button> : null}
                  </> : run.status === "pending" ? <Button size="sm" disabled={busy || !!waiting}
                    onClick={() => void refresh(run.id)}>Check and save result</Button> : null}
                  <Button size="sm" disabled={busy || !!waiting || run.status === "submission_unknown" || run.status === "submitting"}
                    onClick={() => {
                      setDraft(run.settings);
                      setSeed(run.settings.seed === undefined ? "" : String(run.settings.seed));
                      promptInput.current?.focus();
                    }}>Reuse settings</Button>
                </div>
              </li>
            ))}
          </ul>
          {cursor ? <Button size="sm" busy={busy} onClick={() => void loadMore()}>Load earlier runs</Button> : null}
          {preview ? (
            <ImageLightbox open imageId={null} viewKey={preview.id} alt="Generated clip" media="video"
              src={adminFilesApi.previewUrl(path(preview.id))} onClose={() => setPreview(null)} />
          ) : null}
        </section>

        <LegacyClipHistory disabled={busy || !!waiting} onReuse={(old) => {
          const choice = old.media.endFrame ? "pixverse-start-end-v1" : old.media.startFrame ? "pixverse-start-v1" : "pixverse-text-v1";
          setDraft({
            ...defaultDraft, recipe: choice, media: old.media, prompt: old.prompt,
            ratio: choice === "pixverse-text-v1" ? "16:9" : undefined,
          });
          setSeed("");
          promptInput.current?.focus();
        }} />
      </div>
    </PageContainer>
  );
}
