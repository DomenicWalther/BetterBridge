const IMAGE_EXT = new Set([
  "jpg",
  "jpeg",
  "jfif",
  "png",
  "gif",
  "webp",
  "bmp",
  "tiff",
  "tif",
  "heic",
  "heif",
  "cr2",
  "cr3",
  "nef",
  "nrw",
  "arw",
  "dng",
  "orf",
  "raw",
  "rw2",
  "pef",
]);

export function isImageFilename(name: string): boolean {
  const i = name.lastIndexOf(".");
  if (i < 0) return false;
  return IMAGE_EXT.has(name.slice(i + 1).toLowerCase());
}
