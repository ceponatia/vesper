import { IMAGE_GENERATOR_UPLOAD_DATA_URL_MAX_CHARS } from "@/contracts/images/image-generator-upload";

export const REFERENCE_IMAGE_FILE_ACCEPT = "image/png,image/jpeg,image/webp,image/avif,.png,.jpg,.jpeg,.webp,.avif";

/**
 * Mirror the route's data-URL ceiling in bytes. The small header allowance is
 * deliberately conservative: if a file passes this check, base64 plus its MIME
 * prefix fits the contract rather than failing only after the browser reads it.
 */
const DATA_URL_HEADER_CHARS = 64;
const MAX_UPLOAD_BYTES = Math.floor((IMAGE_GENERATOR_UPLOAD_DATA_URL_MAX_CHARS - DATA_URL_HEADER_CHARS) / 4) * 3;
const MAX_UPLOAD_LABEL = `${(MAX_UPLOAD_BYTES / (1024 * 1024)).toFixed(1)} MB`;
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

export async function readReferenceImageFile(file: File): Promise<
  { ok: true; dataUrl: string } | { ok: false; error: string }
> {
  if (!ALLOWED_UPLOAD_MIMES.has(file.type)) {
    return { ok: false, error: "Choose a PNG, JPEG, WebP, or AVIF image." };
  }
  if (file.size > MAX_UPLOAD_BYTES) {
    return { ok: false, error: `That file is too large (max ${MAX_UPLOAD_LABEL}).` };
  }
  try {
    return { ok: true, dataUrl: await readFileAsDataUrl(file) };
  } catch {
    return { ok: false, error: "Could not read that file." };
  }
}
