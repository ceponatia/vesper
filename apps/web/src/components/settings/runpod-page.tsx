"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { IMAGE_REFERENCE_MAX_SOURCE_BYTES } from "@/contracts/images/image-generator-upload";
import {
  runpodIdleMinutes, runpodKind, runpodSessionMinutes, type RunpodStart, type RunpodStatus,
} from "@/contracts/images/runpod";
import type { VideoSettings } from "@/contracts/images/video-lab";
import { useAsyncData } from "@/components/hooks/use-async";
import { PageContainer } from "@/components/shell/app-shell";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Select } from "@/components/ui/select";
import { adminFilesApi } from "@/lib/client/api";
import { runpodApi } from "@/lib/client/api/runpod";
import { VideoLab } from "./video-lab";

const labels: Record<RunpodStatus["phase"], string> = {
  disabled: "Not configured",
  off: "Off",
  starting: "Starting",
  ready: "Ready",
  busy: "Busy",
  stopping: "Stopping",
  error: "Needs attention",
};

const profileLabels = { video: "Video · LTX-2.5", image: "Image · Qwen Image Edit 2511" };
const stages = { checking_models: "Checking model files…", starting_comfy: "Starting ComfyUI…", ready: "ComfyUI ready" };
const clock = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });
const definitelyNotSubmitted = new Set([
  "disabled", "invalid_body", "not_found", "not_ready", "reference_invalid", "worker_busy", "wrong_profile",
  "spool_unconfigured", "recipe_unavailable", "worker_bad_job", "not_file", "unsafe_path", "invalid_path",
]);

function IdleOptions() {
  return <>
    <option value="5">5 minutes</option>
    <option value="15">15 minutes</option>
    <option value="30">30 minutes</option>
    <option value="off">Off</option>
  </>;
}

function idleSelection(value: string) {
  return runpodIdleMinutes.safeParse(value === "off" ? null : Number(value));
}

export function RunpodPage() {
  const { data, error, loading, reload } = useAsyncData(runpodApi.status, []);
  const [action, setAction] = useState<string | null>(null);
  const [notice, setNotice] = useState("");
  const [confirm, setConfirm] = useState(false);
  const [forceLease, setForceLease] = useState<string | null>(null);
  const [settings, setSettings] = useState<RunpodStart>({ profile: "video", idleMinutes: 15, maxMinutes: 60 });
  const [uncertainId, setUncertainId] = useState<string | null>(null);
  const [prompt, setPrompt] = useState("");
  const [path, setPath] = useState("");
  const [upload, setUpload] = useState<File | null>(null);
  const [download, setDownload] = useState<string | null>(null);

  const phase = data?.phase;
  const job = data?.job;
  const session = data?.session;
  const needsReconciliation = uncertainId !== null && uncertainId !== job?.id;
  const editableIdle = session && (phase === "ready" || phase === "busy" || phase === "starting");
  const visibleOutput = download ?? (job?.phase === "saved"
    ? `runpod-${job.id}.${job.kind === "image" ? "png" : "mp4"}` : null);
  const poll = !error && (phase === "starting" || phase === "busy" || phase === "stopping" || phase === "ready");
  useEffect(() => {
    if (!poll || action) return;
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") reload({ silent: true });
    }, 12_000);
    return () => window.clearInterval(timer);
  }, [action, poll, reload]);

  async function perform(label: string, work: () => Promise<void>) {
    setAction(label);
    setNotice("");
    try {
      await work();
    } catch {
      setNotice("Could not confirm the operation. Refresh status before retrying.");
    } finally {
      setAction(null);
      reload({ silent: true });
    }
  }

  function changePower(next: "start" | "stop") {
    setConfirm(false);
    return perform(next, async () => {
      const result = next === "start" ? await runpodApi.start(settings) : await runpodApi.stop();
      if (next === "start" && result.ok && result.data.phase === "starting") setUncertainId(null);
      setNotice(result.ok ? result.data.message ?? "" : result.error.message);
    });
  }

  function forceStop() {
    if (!forceLease || forceLease !== data?.forceStopLease) return;
    return perform("force", async () => {
      const result = await runpodApi.forceStop(forceLease);
      setForceLease(null);
      setNotice(result.ok ? result.data.message ?? "" : result.error.message);
    });
  }

  function changeIdle(value: string) {
    const parsed = idleSelection(value);
    if (!parsed.success) return;
    return perform("idle", async () => {
      const result = await runpodApi.changeIdle(parsed.data);
      if (!result.ok) setNotice(result.error.message);
    });
  }

  function submit() {
    if (!session || needsReconciliation) return;
    return perform("render", async () => {
      let source = path;
      if (upload) {
        if (upload.size > IMAGE_REFERENCE_MAX_SOURCE_BYTES) {
          setNotice("Choose a reference no larger than 4 MiB.");
          return;
        }
        const ext = /\.(png|jpe?g|webp|avif)$/i.exec(upload.name)?.[1];
        if (!ext) {
          setNotice("Choose a PNG, JPEG, WebP, or AVIF reference.");
          return;
        }
        const uploaded = await adminFilesApi.upload({
          path: "", file: new File([upload], `runpod-reference-${crypto.randomUUID()}.${ext}`),
        });
        if (!uploaded.ok) {
          setNotice(uploaded.error.message);
          return;
        }
        source = uploaded.data.entry.path;
        setPath(source);
        setUpload(null);
      }
      await sendRender((id) => runpodApi.submit({ id, kind: session.profile, path: source.trim(), prompt: prompt.trim() }));
    });
  }

  async function sendRender(dispatch: (id: string) => ReturnType<typeof runpodApi.submit>) {
    const id = crypto.randomUUID();
    // Observe an unconfirmed id in the live session before another paid render.
    setUncertainId(id);
    const result = await dispatch(id);
    if (result.ok) {
      setDownload(null);
      setUncertainId(null);
    } else {
      if (definitelyNotSubmitted.has(result.error.code)) setUncertainId(null);
      setNotice(result.error.message);
    }
  }

  function generateVideo(settings: VideoSettings) {
    if (needsReconciliation || action || phase !== "ready" || session?.profile !== "video") return;
    return perform("render", () => sendRender((id) => runpodApi.submitVideo(id, settings)));
  }

  return (
    <PageContainer>
      <h1 className="mb-5 prose-display text-2xl">Runpod worker</h1>
      <section className="space-y-3 rounded-card border border-ink-600 bg-ink-850 p-5">
        <p aria-live="polite">{error ? error.message : phase ? labels[phase] : loading ? "Checking worker…" : "Unknown"}</p>
        {data?.message ? <p className="text-sm text-paper-400">{data.message}</p> : null}
        <div className="flex flex-wrap gap-2">
          {phase === "off" && !error && data?.startAvailable !== false ? <Button disabled={action !== null} onClick={() => setConfirm(true)}>Start GPU</Button> : null}
          {phase && !["disabled", "off", "stopping"].includes(phase) && !error
            ? <Button disabled={action !== null} onClick={() => void changePower("stop")}>Stop GPU</Button> : null}
          {data?.forceStopLease && !error
            ? <Button variant="danger" disabled={action !== null} onClick={() => setForceLease(data.forceStopLease ?? null)}>Force stop</Button>
            : null}
          <Button disabled={action !== null || loading} onClick={() => reload()}>Refresh status</Button>
        </div>
        {confirm && phase === "off" && !error && data?.startAvailable !== false ? (
          <div className="space-y-2">
            <div className="flex flex-wrap gap-3">
              <label className="block">
                Profile
                <Select value={settings.profile} onChange={(event) => {
                  const parsed = runpodKind.safeParse(event.target.value);
                  if (parsed.success) setSettings({ ...settings, profile: parsed.data });
                }}>
                  <option value="video">{profileLabels.video}</option>
                  <option value="image">{profileLabels.image}</option>
                </Select>
              </label>
              <label className="block">
                Idle shutdown
                <Select value={settings.idleMinutes ?? "off"} onChange={(event) => {
                  const parsed = idleSelection(event.target.value);
                  if (parsed.success) setSettings({ ...settings, idleMinutes: parsed.data });
                }}><IdleOptions /></Select>
              </label>
              <label className="block">
                Stop taking jobs after
                <Select value={settings.maxMinutes} onChange={(event) => {
                  const parsed = runpodSessionMinutes.safeParse(Number(event.target.value));
                  if (parsed.success) setSettings({ ...settings, maxMinutes: parsed.data });
                }}>
                  <option value="60">1 hour</option>
                  <option value="120">2 hours</option>
                </Select>
              </label>
            </div>
            <p>Starting the GPU incurs Runpod charges. Accepted work can finish after the session limit.</p>
            <div className="flex gap-2">
              <Button disabled={action !== null} onClick={() => void changePower("start")}>Start paid GPU</Button>
              <Button onClick={() => setConfirm(false)}>Cancel</Button>
            </div>
          </div>
        ) : null}
      </section>
      <ConfirmDialog
        open={forceLease !== null && forceLease === data?.forceStopLease}
        title="Force stop this GPU?"
        confirmLabel="Force stop GPU"
        busy={action === "force"}
        onClose={() => setForceLease(null)}
        onConfirm={() => void forceStop()}
      >
        This stops the unreachable worker immediately and can lose rendering work or files that haven’t reached recovery storage.
      </ConfirmDialog>
      {session ? (
        <section className="space-y-2 py-3" aria-label="Current Runpod session">
          <p>{profileLabels[session.profile]} · {stages[session.stage]}</p>
          {session.stage === "ready"
            ? <p>{session.cachedPossible ? "A previous render may help warm this one." : "The first render still has to load the model."}</p>
            : null}
          <p>Stops taking jobs at {clock.format(session.admissionClosesAtMs)}. Accepted jobs can finish after this time.</p>
          {session.idleClosesAtMs && phase === "ready"
            ? <p>Idle shutdown at {clock.format(session.idleClosesAtMs)}.</p>
            : null}
          {editableIdle ? (
            <label className="block">
              Idle shutdown
              <Select value={session.idleMinutes ?? "off"} disabled={action !== null}
                onChange={(event) => void changeIdle(event.target.value)}><IdleOptions /></Select>
            </label>
          ) : null}
        </section>
      ) : null}
      {phase === "ready" && !error && needsReconciliation ? (
        <p role="status">Submission unconfirmed. Refresh status before proceeding. If it never appears, stop this worker before starting a new session.</p>
      ) : null}
      {phase === "ready" && !error && session && !needsReconciliation && (session.profile === "image" || !data?.videoRecipes) ? (
        <form className="mt-5 space-y-3 rounded-card border border-ink-600 bg-ink-850 p-5"
          onSubmit={(event) => { event.preventDefault(); void submit(); }}>
          <label className="block">
            Prompt
            <textarea className="block w-full rounded border border-ink-600 bg-ink-900 p-2"
              value={prompt} onChange={(event) => setPrompt(event.target.value)} maxLength={2000} required />
          </label>
          <label className="block">
            Reference path in Files
            <input className="block w-full rounded border border-ink-600 bg-ink-900 p-2"
              value={path} onChange={(event) => { setPath(event.target.value); setUpload(null); }}
              maxLength={4096} disabled={upload !== null} />
          </label>
          <label className="block">
            Or upload a reference to Files
            <input className="block w-full" type="file" accept=".png,.jpg,.jpeg,.webp,.avif"
              onChange={(event) => setUpload(event.target.files?.item(0) ?? null)} />
          </label>
          {upload ? <Button type="button" onClick={() => setUpload(null)}>Use Files path instead</Button> : null}
          <Button type="submit" disabled={action !== null || !prompt.trim() || (!upload && !path.trim())}>Run workflow</Button>
        </form>
      ) : null}
      {job?.phase === "output" ? (
        <Button className="mt-4" disabled={action !== null} onClick={() => void perform("save", async () => {
          const result = await runpodApi.import(job.id);
          if (result.ok) {
            setDownload(result.data.path);
            if (!result.data.confirmed) setNotice("Saved in Files. The worker did not confirm receipt.");
          } else setNotice(result.error.message);
        })}>Save result to Files</Button>
      ) : null}
      {job?.phase === "failed" ? <p role="status" className="mt-4">{phase === "ready"
        ? "The last render failed, but ComfyUI is ready for another job."
        : "The last render did not complete. Check the worker before retrying."}</p> : null}
      {job?.phase === "output" && job.metrics?.stagedForRecovery === false
        ? <p role="alert" className="mt-4">Recovery storage was not confirmed. Save this result before stopping the worker.</p> : null}
      {notice ? <p role="status" className="mt-4">{notice}</p> : null}
      {visibleOutput ? <a className="mt-4 block underline" href={adminFilesApi.downloadUrl(visibleOutput)}>Download result</a> : null}
      {phase && phase !== "disabled" ? <VideoLab
        ready={phase === "ready" && !error && session?.profile === "video"}
        disabled={action !== null || needsReconciliation} knownRecipes={data?.acceptsVideoSpool ? data.videoRecipes : undefined}
        spoolReady={data?.videoSpoolReady === true}
        refreshKey={`${phase}/${job?.phase === "saved" && job.kind === "video" ? job.id : ""}`}
        onGenerate={generateVideo} /> : null}
      <Link className="mt-4 block underline" href="/settings/files">Open Files</Link>
    </PageContainer>
  );
}
