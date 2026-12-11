import { createHash } from "node:crypto";
import { AdminFilesError, getAdminFileDownload, uploadAdminFile } from "@/server/admin-files";

export const sha256 = (value: Uint8Array) => createHash("sha256").update(value).digest("hex");

export async function saveVideoFile(path: string, bytes: Uint8Array) {
  try {
    await uploadAdminFile("", path, new ReadableStream<Uint8Array>({
      start(out) { out.enqueue(bytes); out.close(); },
    }));
  } catch (error) {
    if (!(error instanceof AdminFilesError) || error.code !== "already_exists") throw error;
  }
  // Verify bytes readable from durable storage, including an import retry
  // after a lost response. Never acknowledge a different pre-existing file.
  if (!(await videoFileMatches(path, bytes.byteLength, sha256(bytes)))) {
    throw new Error("Durable video did not match the downloaded file");
  }
}

export async function videoFileMatches(path: string, size: number | null, digest: string) {
  try {
    const file = await getAdminFileDownload(path);
    try {
      if (size !== null && file.size !== size) return false;
      const hash = createHash("sha256");
      for await (const chunk of file.handle.createReadStream({ autoClose: false })) {
        if (!(chunk instanceof Uint8Array)) return false;
        hash.update(chunk);
      }
      return hash.digest("hex") === digest;
    } finally {
      await file.handle.close().catch(() => undefined);
    }
  } catch {
    return false;
  }
}

/** Basic container integrity, not a decode or a claim about visual quality. */
export function isVideoMp4(bytes: Buffer): boolean {
  function boxes(start: number, end: number) {
    const items: Array<{ name: string; start: number; end: number }> = [];
    for (let at = start; at < end;) {
      if (at + 8 > end || items.length >= 10_000) return [];
      let size = bytes.readUInt32BE(at);
      const name = bytes.toString("ascii", at + 4, at + 8);
      const header = size === 1 ? 16 : 8;
      if (at + header > end) return [];
      if (size === 1) size = Number(bytes.readBigUInt64BE(at + 8));
      else if (size === 0) size = end - at;
      if (size < header || size > end - at) return [];
      items.push({ name, start: at + header, end: at + size });
      at += size;
    }
    return items;
  }

  const root = boxes(0, bytes.length);
  if (!root.some((box) => box.name === "ftyp" && box.end - box.start >= 8)
    || !root.some((box) => box.name === "mdat" && box.start < box.end)) return false;
  const movie = root.find((box) => box.name === "moov");
  if (!movie) return false;
  return boxes(movie.start, movie.end).filter((box) => box.name === "trak").some((track) => {
    const media = boxes(track.start, track.end).find((box) => box.name === "mdia");
    if (!media) return false;
    return boxes(media.start, media.end).some((box) => box.name === "hdlr" &&
      box.end - box.start >= 12 && bytes.toString("ascii", box.start + 8, box.start + 12) === "vide");
  });
}
