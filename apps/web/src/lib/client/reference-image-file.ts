import { SCENE_POSE_MAX_UPLOAD_BYTES } from "@/contracts/images/image-generator-upload";

export const REFERENCE_IMAGE_FILE_ACCEPT = "image/png,image/jpeg,image/webp,image/avif,.png,.jpg,.jpeg,.webp,.avif";

const ALLOWED_UPLOAD_MIMES = new Set(["image/png", "image/jpeg", "image/webp", "image/avif"]);

function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === "string") resolve(reader.result);
      else reject(new Error("Could not read that file."));
    };
    reader.onerror = () => reject(new Error("Could not read that file."));
    reader.readAsDataURL(file);
  });
}

export async function readReferenceImageFile(file: File, maxBytes = SCENE_POSE_MAX_UPLOAD_BYTES): Promise<
  { ok: true; dataUrl: string } | { ok: false; error: string }
> {
  if (!ALLOWED_UPLOAD_MIMES.has(file.type)) {
    return { ok: false, error: "Choose a PNG, JPEG, WebP, or AVIF image." };
  }
  if (file.size > maxBytes) {
    return { ok: false, error: `That file is too large (max ${Number((maxBytes / (1024 * 1024)).toFixed(1))} MiB).` };
  }
  try {
    return { ok: true, dataUrl: await readFileAsDataUrl(file) };
  } catch {
    return { ok: false, error: "Could not read that file." };
  }
}
