export const IMAGE_UPLOAD_CHUNK_BYTES = 48 * 1024;
export const MAX_IMAGE_UPLOAD_BYTES = 8 * 1024 * 1024;
export const MAX_IMAGE_UPLOADS_PER_SESSION = 16;
export const MAX_IMAGE_UPLOAD_SESSION_BYTES = 64 * 1024 * 1024;

export const IMAGE_MIME_EXTENSIONS = Object.freeze({
  "image/gif": "gif",
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
} as const);

export type SupportedImageMimeType = keyof typeof IMAGE_MIME_EXTENSIONS;

export function isSupportedImageMimeType(
  value: string,
): value is SupportedImageMimeType {
  return Object.hasOwn(IMAGE_MIME_EXTENSIONS, value);
}

export function isImageUploadRequestId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
      value,
    )
  );
}
