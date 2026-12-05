"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { IMAGE_REFERENCE_MAX_SOURCE_BYTES } from "@/contracts/images/image-generator-upload";
import { runpodKind, type RunpodKind, type RunpodStatus } from "@/contracts/images/runpod";
import { useAsyncData } from "@/components/hooks/use-async";
import { PageContainer } from "@/components/shell/app-shell";
import { Button } from "@/components/ui/button";
import { Select } from "@/components/ui/select";
import { adminFilesApi } from "@/lib/client/api";
import { runpodApi } from "@/lib/client/api/runpod";

const labels: Record<RunpodStatus["phase"], string> = {
  disabled: "Not configured",
  off: "Off",
  starting: "Starting",
  ready: "Ready",
  busy: "Busy",
  stopping: "Stopping",
  error: "Needs attention",
};

export function RunpodPage() {
  const { data, error, loading, reload } = useAsyncData(runpodApi.status, []);
  const [action, setAction] = useState<string | null>(null);
  const [notice, setNotice] = useState("");
  const [confirm, setConfirm] = useState(false);
  const [kind, setKind] = useState<RunpodKind>("image");
  const [prompt, setPrompt] = useState("");
  const [path, setPath] = useState("");
  const [upload, setUpload] = useState<File | null>(null);
  const [download, setDownload] = useState<string | null>(null);

  const phase = data?.phase;
  const job = data?.job;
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
      const result = await runpodApi[next]();
      setNotice(result.ok ? result.data.message ?? "" : result.error.message);
    });
  }

  function submit() {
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
      const result = await runpodApi.submit({ id: crypto.randomUUID(), kind, path: source.trim(), prompt: prompt.trim() });
      if (result.ok) setDownload(null);
      else setNotice(result.error.message);
    });
  }

  return (
    <PageContainer>
      <h1 className="mb-5 prose-display text-2xl">Runpod worker</h1>
      <section className="space-y-3 rounded-card border border-ink-600 bg-ink-850 p-5">
        <p aria-live="polite">{error ? error.message : phase ? labels[phase] : loading ? "Checking worker…" : "Unknown"}</p>
        {data?.message ? <p className="text-sm text-paper-400">{data.message}</p> : null}
        <div className="flex flex-wrap gap-2">
          {phase === "off" && !error ? <Button disabled={action !== null} onClick={() => setConfirm(true)}>Start GPU</Button> : null}
          {phase && !["disabled", "off", "stopping"].includes(phase) && !error
            ? <Button disabled={action !== null} onClick={() => void changePower("stop")}>Stop GPU</Button> : null}
          <Button disabled={action !== null || loading} onClick={() => reload()}>Refresh status</Button>
        </div>
        {confirm && phase === "off" && !error ? (
          <div className="space-y-2">
            <p>Starting the GPU incurs Runpod charges. It shuts down after 15 minutes without work.</p>
            <div className="flex gap-2">
              <Button disabled={action !== null} onClick={() => void changePower("start")}>Start paid GPU</Button>
              <Button onClick={() => setConfirm(false)}>Cancel</Button>
            </div>
          </div>
        ) : null}
      </section>
      {phase === "ready" && !error ? (
        <form className="mt-5 space-y-3 rounded-card border border-ink-600 bg-ink-850 p-5"
          onSubmit={(event) => { event.preventDefault(); void submit(); }}>
          <label className="block">
            Workflow
            <Select value={kind} onChange={(event) => {
              const selected = runpodKind.safeParse(event.target.value);
              if (selected.success) setKind(selected.data);
            }}>
              <option value="image">Qwen Image Edit 2511</option>
              <option value="video">LTX-2.5 image to video</option>
            </Select>
          </label>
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
      {job?.phase === "failed" ? <p role="status" className="mt-4">The last job did not complete. Check the worker before retrying.</p> : null}
      {notice ? <p role="status" className="mt-4">{notice}</p> : null}
      {visibleOutput ? <a className="mt-4 block underline" href={adminFilesApi.downloadUrl(visibleOutput)}>Download result</a> : null}
      <Link className="mt-4 block underline" href="/settings/files">Open Files</Link>
    </PageContainer>
  );
}
