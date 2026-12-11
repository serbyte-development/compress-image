import { createHash, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { promisify } from "node:util";
import {
  access,
  chmod,
  copyFile,
  mkdtemp,
  readFile,
  rename,
  rm,
  stat,
} from "node:fs/promises";
import path from "node:path";
import sharp, { type Metadata } from "sharp";

// This extension intentionally replaces image files in place. Disable libvips'
// operation cache so later reads of the same path cannot observe stale pixels
// or dimensions from before an atomic replacement.
sharp.cache(false);

const execFileAsync = promisify(execFile);

export const SUPPORTED_EXTENSIONS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
  ".gif",
  ".avif",
]);

export const IMAGE_FORMATS = ["png", "jpeg", "webp", "gif", "avif"] as const;
export type ImageFormat = (typeof IMAGE_FORMATS)[number];
export type ImageTarget = number | ImageFormat;

export interface ImageSettings {
  compressionMode: "auto" | "lossless" | "lossy";
  quality: number;
  maxColors: number;
  preserveOriginal: boolean;
}

export const DEFAULT_IMAGE_SETTINGS: Readonly<ImageSettings> = {
  compressionMode: "lossy",
  quality: 90,
  maxColors: 0,
  preserveOriginal: true,
};

export function normalizeImageSettings(
  settings: Partial<ImageSettings> = {},
): ImageSettings {
  const { quality, maxColors } = settings;
  return {
    compressionMode:
      settings.compressionMode === "auto" ||
      settings.compressionMode === "lossy" ||
      settings.compressionMode === "lossless"
        ? settings.compressionMode
        : DEFAULT_IMAGE_SETTINGS.compressionMode,
    quality:
      typeof quality === "number" &&
      Number.isInteger(quality) &&
      quality >= 1 &&
      quality <= 100
        ? quality
        : DEFAULT_IMAGE_SETTINGS.quality,
    maxColors:
      typeof maxColors === "number" &&
      Number.isInteger(maxColors) &&
      maxColors >= 2 &&
      maxColors <= 256
        ? maxColors
        : 0,
    preserveOriginal: settings.preserveOriginal !== false,
  };
}

export interface ToolPaths {
  oxipng: string;
  jpegtran: string;
}

export type CompressionResult =
  | {
      status: "compressed";
      format: ImageFormat;
      originalBytes: number;
      optimizedBytes: number;
      originalBackupPath: string | null;
    }
  | {
      status: "unchanged";
      format: ImageFormat;
      originalBytes: number;
    };

export type ResizeResult =
  | {
      status: "resized";
      format: ImageFormat;
      originalBytes: number;
      resizedBytes: number;
      originalWidth: number;
      originalHeight: number;
      resizedWidth: number;
      resizedHeight: number;
      originalBackupPath: string | null;
    }
  | {
      status: "unchanged";
      format: ImageFormat;
      originalBytes: number;
      originalWidth: number;
      originalHeight: number;
      targetWidth: number;
      reason: "at-or-below-target" | "would-increase-size";
    };

export interface ConversionResult {
  status: "converted";
  format: ImageFormat;
  sourceFormat: ImageFormat;
  originalBytes: number;
  convertedBytes: number;
  outputPath: string;
}

interface ImageSnapshot {
  format: string;
  width: number;
  height: number;
  pages: number;
  pageHeight: number | null;
  loop: number | null;
  delay: readonly number[];
  orientation: number | null;
  hasAlpha: boolean;
  pixelHash: string;
  iccHash: string | null;
}

interface ImageInfo {
  format: ImageFormat;
  metadata: Metadata;
  lossy: boolean;
}

interface EncodingPlan {
  format: ImageFormat;
  targetWidth: number | undefined;
  converting: boolean;
  transform: boolean;
  nativeOptimizer: "png" | "jpeg" | undefined;
  qualities: readonly (number | null)[];
  maxColors: number;
}

export class UnsupportedImageError extends Error {}
export class UnsafeOptimizationError extends Error {}

function displayDimensions({ metadata }: ImageInfo): {
  width: number;
  height: number;
} {
  return {
    width: metadata.autoOrient.width,
    height: metadata.pageHeight ?? metadata.autoOrient.height,
  };
}

function avifBitdepth(metadata: Metadata): 8 | 10 | 12 {
  return metadata.bitsPerSample === 10 || metadata.bitsPerSample === 12
    ? metadata.bitsPerSample
    : 8;
}

function webpEncoding(
  source: Buffer,
): "animated" | "lossy" | "lossless" | "unknown" {
  if (
    source.length < 12 ||
    source.toString("ascii", 0, 4) !== "RIFF" ||
    source.toString("ascii", 8, 12) !== "WEBP"
  ) {
    return "unknown";
  }

  let encoding: "lossy" | "lossless" | "unknown" = "unknown";
  let offset = 12;
  while (offset + 8 <= source.length) {
    const type = source.toString("ascii", offset, offset + 4);
    const size = source.readUInt32LE(offset + 4);
    const dataStart = offset + 8;
    const dataEnd = dataStart + size;
    if (dataEnd > source.length) {
      throw new UnsafeOptimizationError("Malformed WebP container");
    }

    if (type === "ANIM" || type === "ANMF") return "animated";
    if (
      type === "VP8X" &&
      size >= 1 &&
      (source.readUInt8(dataStart) & 0x02) !== 0
    ) {
      return "animated";
    }
    if (type === "VP8 ") encoding = "lossy";
    if (type === "VP8L") encoding = "lossless";

    offset = dataEnd + (size % 2);
  }

  return encoding;
}

// Sharp can read an APNG's first frame as a static PNG. Inspect chunk headers
// without inflating pixels, including for single-frame APNG containers.
function pngIsAnimated(source: Buffer): boolean {
  if (
    source.length < 8 ||
    !source
      .subarray(0, 8)
      .equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
  )
    return false;
  for (let offset = 8; offset + 12 <= source.length;) {
    const size = source.readUInt32BE(offset);
    const type = source.toString("ascii", offset + 4, offset + 8);
    const end = offset + 12 + size;
    if (end > source.length)
      throw new UnsafeOptimizationError("Malformed PNG container");
    if (type === "acTL") return true;
    if (type === "IEND") return false;
    offset = end;
  }
  return false;
}

function formatForExtension(extension: string): ImageFormat | undefined {
  switch (extension.toLowerCase()) {
    case ".png":
      return "png";
    case ".jpg":
    case ".jpeg":
      return "jpeg";
    case ".webp":
      return "webp";
    case ".gif":
      return "gif";
    case ".avif":
      return "avif";
    default:
      return undefined;
  }
}

export function getImageFormat(filePath: string): ImageFormat | undefined {
  return formatForExtension(path.extname(filePath));
}

async function renderHash(
  filePath: string,
  { format, metadata }: ImageInfo,
): Promise<string> {
  const pipeline = sharp(filePath, {
    animated: format === "gif",
  });
  // Keep all 16-bit PNG sample values in the lossless comparison.
  const highPrecision = format === "png" && metadata.depth === "ushort";
  if (highPrecision) pipeline.toColourspace("rgb16");
  const { data, info } = await pipeline
    .ensureAlpha()
    .raw({ depth: highPrecision ? "ushort" : "uchar" })
    .toBuffer({ resolveWithObject: true });

  return createHash("sha256")
    .update(`${info.width}x${info.height}x${info.channels}:`)
    .update(data)
    .digest("hex");
}

async function inspectImage(
  filePath: string,
  format: ImageFormat,
): Promise<ImageInfo> {
  const encoding =
    format === "webp" ? webpEncoding(await readFile(filePath)) : undefined;
  if (encoding === "animated") {
    throw new UnsupportedImageError("Animated WebP is not supported yet");
  }
  if (format === "png" && pngIsAnimated(await readFile(filePath))) {
    throw new UnsupportedImageError("Animated PNG (APNG) is not supported");
  }
  let metadata: Metadata;
  try {
    metadata = await sharp(filePath, {
      animated: format === "gif",
    }).metadata();
  } catch (error) {
    if (format === "avif") {
      throw new UnsupportedImageError(
        "AVIF image sequences or unsupported AVIF containers are not supported",
      );
    }
    throw error;
  }

  const formatMatches =
    format === "avif"
      ? metadata.format === "heif" &&
        metadata.mediaType === "image/avif" &&
        metadata.compression === "av1"
      : metadata.format === format;
  if (!formatMatches) {
    throw new UnsupportedImageError(
      `File extension does not match image data (${path.extname(filePath)} contains ${metadata.format ?? "unknown"})`,
    );
  }

  if (format === "webp" && (metadata.pages ?? 1) > 1) {
    throw new UnsupportedImageError("Animated WebP is not supported yet");
  }
  if (format === "avif" && (metadata.pages ?? 1) > 1) {
    throw new UnsupportedImageError("Multi-image AVIF is not supported");
  }
  if (!metadata.width || !metadata.height) {
    throw new UnsafeOptimizationError("Could not determine image dimensions");
  }
  return {
    format,
    metadata,
    // AVIF losslessness is not exposed by Sharp. Preserve its quality in Auto.
    lossy: format === "jpeg" || encoding === "lossy",
  };
}

async function exactSnapshot(
  filePath: string,
  source: ImageInfo,
): Promise<ImageSnapshot> {
  const { metadata } = source;
  return {
    format: metadata.format,
    width: metadata.width,
    height: metadata.height,
    pages: metadata.pages ?? 1,
    pageHeight: metadata.pageHeight ?? null,
    loop: metadata.loop ?? null,
    delay: metadata.delay ?? [],
    orientation: metadata.orientation ?? null,
    hasAlpha: metadata.hasAlpha ?? false,
    iccHash: metadata.icc
      ? createHash("sha256").update(metadata.icc).digest("hex")
      : null,
    pixelHash: await renderHash(filePath, source),
  };
}

export async function snapshotImage(
  filePath: string,
  expectedFormat?: ImageFormat,
): Promise<ImageSnapshot> {
  const format = expectedFormat ?? getImageFormat(filePath);
  if (!format) {
    throw new UnsupportedImageError(
      `Unsupported image format: ${path.extname(filePath) || "unknown"}`,
    );
  }
  return exactSnapshot(filePath, await inspectImage(filePath, format));
}

export function snapshotsMatch(
  before: ImageSnapshot,
  after: ImageSnapshot,
): boolean {
  // Decoded RGBA comparison already protects real transparency. Do not reject
  // a smaller candidate just because an optimizer removes an unused, fully
  // opaque alpha channel from the container.
  const { hasAlpha: _beforeHasAlpha, ...beforeComparable } = before;
  const { hasAlpha: _afterHasAlpha, ...afterComparable } = after;
  return JSON.stringify(beforeComparable) === JSON.stringify(afterComparable);
}

async function runTool(
  executable: string,
  args: readonly string[],
): Promise<void> {
  await access(executable);
  try {
    await execFileAsync(executable, [...args], {
      windowsHide: true,
      maxBuffer: 1024 * 1024,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`${path.basename(executable)} failed: ${message}`);
  }
}

async function candidateExists(candidate: string): Promise<boolean> {
  try {
    return (await stat(candidate)).size > 0;
  } catch {
    return false;
  }
}

async function optimizePng(
  input: string,
  tempDir: string,
  oxipng: string,
  isInterlaced: boolean,
): Promise<string[]> {
  const candidates: Array<{ output: string; args: string[] }> = [
    {
      output: path.join(tempDir, "png-o1-keep.png"),
      args: ["-o", "1", "-i", "keep", "--out"],
    },
  ];

  if (isInterlaced) {
    candidates.push({
      output: path.join(tempDir, "png-o1-deinterlace.png"),
      args: ["-o", "1", "-i", "off", "--out"],
    });
  }

  const outputs: string[] = [];
  for (const candidate of candidates) {
    await runTool(oxipng, [...candidate.args, candidate.output, input]);
    if (await candidateExists(candidate.output)) outputs.push(candidate.output);
  }
  return outputs;
}

async function optimizeJpeg(
  input: string,
  tempDir: string,
  jpegtran: string,
): Promise<string[]> {
  const output = path.join(tempDir, "jpeg-mozjpeg-progressive-fastcrush.jpg");
  await runTool(jpegtran, [
    "-copy",
    "all",
    "-optimize",
    "-progressive",
    "-fastcrush",
    "-outfile",
    output,
    input,
  ]);
  return (await candidateExists(output)) ? [output] : [];
}

async function validateTransform(
  input: string,
  output: string,
  before: ImageInfo,
  after: ImageInfo,
  plan: EncodingPlan,
): Promise<void> {
  const beforeDimensions = displayDimensions(before);
  const afterDimensions = displayDimensions(after);
  const targetWidth = plan.targetWidth ?? beforeDimensions.width;
  const expectedHeight = Math.max(
    1,
    Math.round(
      (beforeDimensions.height * targetWidth) / beforeDimensions.width,
    ),
  );
  const failures: string[] = [];

  if (after.format !== plan.format) failures.push("format");
  if (afterDimensions.width !== targetWidth) failures.push("width");
  if (afterDimensions.height !== expectedHeight) failures.push("aspect ratio");
  const source = before.metadata;
  const encoded = after.metadata;
  if ((encoded.pages ?? 1) !== (plan.converting ? 1 : (source.pages ?? 1)))
    failures.push("frame count");
  if (!plan.converting) {
    if ((source.loop ?? null) !== (encoded.loop ?? null)) failures.push("loop");
    if (
      JSON.stringify(source.delay ?? []) !== JSON.stringify(encoded.delay ?? [])
    )
      failures.push("frame timing");
  }
  // Palette encoders may remove an unused opaque alpha channel. Compare
  // actual transparency when the channel changes or colors are reduced.
  if (plan.converting && plan.format === "jpeg") {
    if (encoded.hasAlpha) failures.push("alpha");
  } else if (
    !(plan.converting && plan.format === "gif") &&
    (!!source.hasAlpha !== !!encoded.hasAlpha ||
      (plan.maxColors > 0 && source.hasAlpha))
  ) {
    const [beforeOpaque, afterOpaque] = await Promise.all([
      source.hasAlpha
        ? sharp(input, { animated: (source.pages ?? 1) > 1 })
            .stats()
            .then((stats) => stats.isOpaque)
        : true,
      encoded.hasAlpha
        ? sharp(output, { animated: (encoded.pages ?? 1) > 1 })
            .stats()
            .then((stats) => stats.isOpaque)
        : true,
    ]);
    if (beforeOpaque !== afterOpaque) failures.push("alpha");
  }
  if (failures.length > 0) {
    throw new UnsafeOptimizationError(
      `Encoded output failed validation: ${failures.join(", ")}`,
    );
  }
}

// Ignore hidden RGB and weigh visible pixels by opacity. A predominantly
// white image needs a dark matte to remain visible when flattened.
async function conversionBackground(input: string): Promise<string> {
  const { data, info } = await sharp(input)
    .resize({
      width: 128,
      height: 128,
      fit: "inside",
      withoutEnlargement: true,
    })
    .toColourspace("srgb")
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  let visible = 0;
  let white = 0;
  for (let i = 0; i < data.length; i += info.channels) {
    const alpha = data[i + 3]!;
    visible += alpha;
    if (Math.min(data[i]!, data[i + 1]!, data[i + 2]!) >= 235) white += alpha;
  }
  return visible > 0 && white / visible >= 0.85 ? "#000000" : "#ffffff";
}

async function createEncodedImage(
  input: string,
  output: string,
  source: ImageInfo,
  plan: EncodingPlan,
  quality: number | null,
): Promise<ImageInfo> {
  const { format, targetWidth, converting, transform, maxColors } = plan;
  const metadata = source.metadata;
  let pipeline = sharp(input, {
    animated: !converting && source.format === "gif",
  });

  // Bake EXIF orientation into static-image pixels before transformation.
  if (transform && (converting || format !== "gif")) {
    pipeline = pipeline.autoOrient();
  }

  if (targetWidth !== undefined) {
    pipeline = pipeline.resize({
      width: targetWidth,
      kernel: "lanczos3",
      withoutEnlargement: true,
      fastShrinkOnLoad: false,
    });
  }

  if (converting && metadata.hasAlpha) {
    // GIF uses binary alpha. If every visible pixel is below its alpha
    // threshold, flatten instead of producing an entirely invisible image.
    const maxAlpha =
      format === "gif"
        ? ((await sharp(input).stats()).channels.at(-1)?.max ?? 0)
        : 0;
    const alphaThreshold = metadata.depth === "ushort" ? 32768 : 128;
    if (
      format === "jpeg" ||
      (format === "gif" && maxAlpha > 0 && maxAlpha < alphaThreshold)
    ) {
      pipeline = pipeline.flatten({
        background: await conversionBackground(input),
      });
    }
  }

  if (metadata.icc) {
    pipeline = transform
      ? pipeline.withIccProfile("srgb")
      : pipeline.keepIccProfile();
  }
  if (!transform && metadata.exif) pipeline = pipeline.keepExif();
  if (metadata.xmp) pipeline = pipeline.keepXmp();

  switch (format) {
    case "png":
      // Sharp's default PNG output is 8-bit. Preserve high-bit input when
      // the destination is PNG and palette quantization was not requested.
      if (metadata.depth === "ushort" && maxColors === 0) {
        pipeline = pipeline.pipelineColourspace("rgb16").toColourspace("rgb16");
      }
      pipeline = pipeline.png({
        compressionLevel: 0,
        palette: maxColors > 0,
        ...(maxColors > 0 ? { colours: maxColors } : {}),
      });
      break;
    case "jpeg":
      pipeline = pipeline.jpeg({
        quality: quality ?? 95,
        chromaSubsampling: "4:4:4",
        progressive: false,
        optimiseCoding: false,
      });
      break;
    case "webp":
      pipeline = pipeline.webp({
        lossless: quality === null,
        ...(quality === null ? {} : { quality }),
        alphaQuality: 100,
        effort: quality === null ? 6 : 4,
        exact: true,
      });
      break;
    case "gif":
      pipeline = pipeline.gif({
        effort: transform ? 10 : 7,
        ...(transform
          ? {
              colours: maxColors || 256,
              ...(maxColors > 0 ? { reuse: false } : {}),
            }
          : { reuse: true, interPaletteMaxError: 0 }),
        dither: 1,
        interFrameMaxError: 0,
        keepDuplicateFrames: true,
        loop: metadata.loop,
        delay: metadata.delay?.length ? [...metadata.delay] : undefined,
      });
      break;
    case "avif":
      pipeline = pipeline.avif({
        lossless: quality === null,
        ...(quality === null ? {} : { quality }),
        effort: 4,
        bitdepth: avifBitdepth(metadata),
      });
      break;
  }

  await pipeline.toFile(output);
  return inspectImage(output, format);
}

function planEncoding(
  source: ImageInfo,
  target: ImageTarget | undefined,
  preferences: ImageSettings,
): EncodingPlan {
  const converting = typeof target === "string";
  const targetWidth = typeof target === "number" ? target : undefined;
  const format = converting ? target : source.format;
  const nativeOptimizer =
    format === "png" || format === "jpeg" ? format : undefined;
  const lossy = preferences.compressionMode === "lossy";
  const autoLossy = preferences.compressionMode === "auto" && source.lossy;
  // Round down to a supported palette capacity.
  const maxColors =
    lossy && preferences.maxColors > 0 && (format === "png" || format === "gif")
      ? 2 ** Math.floor(Math.log2(preferences.maxColors))
      : 0;
  const usesQuality =
    format === "jpeg" || format === "webp" || format === "avif";
  // Auto JPEG compression retains its efficient coefficient-level optimizer.
  const transform =
    target !== undefined ||
    (lossy && (usesQuality || maxColors > 0)) ||
    (autoLossy && source.format === "webp");
  let qualities: readonly (number | null)[] = [null];
  if (transform && usesQuality) {
    if (lossy) qualities = [preferences.quality];
    else if (autoLossy)
      qualities =
        targetWidth === undefined
          ? [85]
          : format === "jpeg"
            ? [95, 90, 85, 80]
            : [90, 85, 80];
  }
  return {
    format,
    converting,
    targetWidth,
    transform,
    nativeOptimizer,
    qualities,
    maxColors,
  };
}

async function chooseSmallestValidCandidate(
  candidates: readonly string[],
  originalPath: string,
  originalInfo: ImageInfo,
  originalBytes: number,
): Promise<{ path: string; bytes: number } | undefined> {
  let best: { path: string; bytes: number } | undefined;
  let originalSnapshot: ImageSnapshot | undefined;

  for (const candidate of candidates) {
    const candidateStat = await stat(candidate);
    if (candidateStat.size >= originalBytes) continue;

    originalSnapshot ??= await exactSnapshot(originalPath, originalInfo);
    const candidateSnapshot = await snapshotImage(
      candidate,
      originalInfo.format,
    );
    if (!snapshotsMatch(originalSnapshot, candidateSnapshot)) continue;

    if (!best || candidateStat.size < best.bytes) {
      best = { path: candidate, bytes: candidateStat.size };
    }
  }

  return best;
}

async function copyToAvailablePath(
  source: string,
  destination: string,
): Promise<string> {
  const { dir, name, ext } = path.parse(destination);
  for (let version = 1; ; version += 1) {
    const suffix = version === 1 ? "" : `-${version}`;
    const output = path.join(dir, `${name}${suffix}${ext}`);
    try {
      await copyFile(source, output, constants.COPYFILE_EXCL);
      return output;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
}

function saveOriginal(input: string): Promise<string> {
  const { dir, name, ext } = path.parse(input);
  return copyToAvailablePath(input, path.join(dir, `${name}-original${ext}`));
}

async function replaceSafely(
  input: string,
  optimized: string,
  tempDir: string,
  preserveOriginal: boolean,
): Promise<string | null> {
  const inputStat = await stat(input);
  // Keep recovery outside the temporary directory, which is always cleaned
  // up by the pipeline. Remove it after a safe replacement if disabled.
  const backup = await saveOriginal(input);

  try {
    try {
      await rename(optimized, input);
    } catch {
      const displaced = path.join(tempDir, `displaced-${randomUUID()}.bak`);
      await rename(input, displaced);
      try {
        await rename(optimized, input);
      } catch (error) {
        await rename(displaced, input);
        throw error;
      }
      await rm(displaced, { force: true });
    }

    if (process.platform !== "win32") {
      await chmod(input, inputStat.mode);
    }
  } catch (error) {
    try {
      await copyFile(backup, input);
    } catch (restoreError) {
      throw new Error(
        `Could not restore the original. Recovery copy: ${backup}`,
        { cause: restoreError },
      );
    }
    if (!preserveOriginal) await rm(backup, { force: true }).catch(() => {});
    throw error;
  }
  if (!preserveOriginal) {
    try {
      await rm(backup, { force: true });
      return null;
    } catch {
      // Report the backup if it could not be removed.
    }
  }
  return backup;
}

export function processImage(
  input: string,
  tools: ToolPaths,
  target?: undefined,
  settings?: Partial<ImageSettings>,
): Promise<CompressionResult>;
export function processImage(
  input: string,
  tools: ToolPaths,
  targetWidth: number,
  settings?: Partial<ImageSettings>,
): Promise<ResizeResult>;
export function processImage(
  input: string,
  tools: ToolPaths,
  targetFormat: ImageFormat,
  settings?: Partial<ImageSettings>,
): Promise<ConversionResult>;
export function processImage(
  input: string,
  tools: ToolPaths,
  target?: ImageTarget,
  settings?: Partial<ImageSettings>,
): Promise<CompressionResult | ResizeResult | ConversionResult>;
export async function processImage(
  input: string,
  tools: ToolPaths,
  target?: ImageTarget,
  settings?: Partial<ImageSettings>,
): Promise<CompressionResult | ResizeResult | ConversionResult> {
  const preferences = normalizeImageSettings(settings);
  const targetWidth = typeof target === "number" ? target : undefined;
  const targetFormat = typeof target === "string" ? target : undefined;
  if (
    targetWidth !== undefined &&
    (!Number.isInteger(targetWidth) || targetWidth <= 0)
  ) {
    throw new Error("Resize width must be a positive integer");
  }

  const format = getImageFormat(input);
  if (!format) {
    throw new UnsupportedImageError(
      `Unsupported image format: ${path.extname(input) || "unknown"}`,
    );
  }

  const originalStat = await stat(input);
  if (!originalStat.isFile()) {
    throw new UnsupportedImageError("Selected resource is not a file");
  }

  const source = await inspectImage(input, format);

  if (targetFormat !== undefined) {
    if (!IMAGE_FORMATS.includes(targetFormat)) {
      throw new UnsupportedImageError(
        `Unsupported target format: ${targetFormat}`,
      );
    }
    if ((source.metadata.pages ?? 1) > 1) {
      throw new UnsupportedImageError(
        "Animated image conversion is not supported; the original was preserved",
      );
    }
    if (targetFormat === format) {
      throw new UnsupportedImageError(
        `Image is already ${format.toUpperCase()}`,
      );
    }
  }

  const originalDimensions = displayDimensions(source);
  const original = { format, originalBytes: originalStat.size };
  const dimensions = {
    originalWidth: originalDimensions.width,
    originalHeight: originalDimensions.height,
  };
  if (targetWidth !== undefined && originalDimensions.width <= targetWidth) {
    return {
      status: "unchanged",
      ...original,
      ...dimensions,
      targetWidth,
      reason: "at-or-below-target",
    };
  }

  const plan = planEncoding(source, target, preferences);
  const tempDir = await mkdtemp(
    path.join(path.dirname(input), ".compress-image-"),
  );

  try {
    // Explicit conversion may grow; in-place operations may never grow.
    const maxBytes =
      targetFormat !== undefined
        ? Infinity
        : originalStat.size - (targetWidth === undefined ? 1 : 0);
    for (const quality of plan.qualities) {
      let workingPath = input;
      let workingBytes = originalStat.size;
      let workingInfo = source;
      const attemptDir = await mkdtemp(path.join(tempDir, "attempt-"));

      if (plan.transform || !plan.nativeOptimizer) {
        workingPath = path.join(
          attemptDir,
          `encoded.${plan.format === "jpeg" ? "jpg" : plan.format}`,
        );
        workingInfo = await createEncodedImage(
          input,
          workingPath,
          source,
          plan,
          quality,
        );
        workingBytes = (await stat(workingPath)).size;

        if (!plan.nativeOptimizer && workingBytes > maxBytes) {
          await rm(attemptDir, { recursive: true, force: true });
          continue;
        }

        if (plan.transform) {
          await validateTransform(
            input,
            workingPath,
            source,
            workingInfo,
            plan,
          );
        } else if (
          !snapshotsMatch(
            await exactSnapshot(input, source),
            await exactSnapshot(workingPath, workingInfo),
          )
        ) {
          await rm(attemptDir, { recursive: true, force: true });
          continue;
        }
      }

      const optimized = plan.nativeOptimizer
        ? await chooseSmallestValidCandidate(
            plan.nativeOptimizer === "png"
              ? await optimizePng(
                  workingPath,
                  attemptDir,
                  tools.oxipng,
                  workingInfo.metadata.isProgressive,
                )
              : await optimizeJpeg(workingPath, attemptDir, tools.jpegtran),
            workingPath,
            workingInfo,
            workingBytes,
          )
        : undefined;
      const finalPath = optimized?.path ?? workingPath;
      const finalBytes = optimized?.bytes ?? workingBytes;
      if (finalBytes > maxBytes) {
        await rm(attemptDir, { recursive: true, force: true });
        continue;
      }

      if (targetFormat !== undefined) {
        const { dir, name } = path.parse(input);
        const extension = targetFormat === "jpeg" ? "jpg" : targetFormat;
        const outputPath = await copyToAvailablePath(
          finalPath,
          path.join(dir, `${name}.${extension}`),
        );
        return {
          status: "converted",
          format: targetFormat,
          sourceFormat: format,
          originalBytes: originalStat.size,
          convertedBytes: finalBytes,
          outputPath,
        };
      }

      const originalBackupPath = await replaceSafely(
        input,
        finalPath,
        tempDir,
        preferences.preserveOriginal,
      );
      if (targetWidth === undefined) {
        return {
          status: "compressed",
          ...original,
          optimizedBytes: finalBytes,
          originalBackupPath,
        };
      }

      const resizedDimensions = displayDimensions(workingInfo);
      return {
        status: "resized",
        ...original,
        ...dimensions,
        resizedBytes: finalBytes,
        resizedWidth: resizedDimensions.width,
        resizedHeight: resizedDimensions.height,
        originalBackupPath,
      };
    }
    if (targetWidth === undefined) return { status: "unchanged", ...original };
    return {
      status: "unchanged",
      ...original,
      ...dimensions,
      targetWidth,
      reason: "would-increase-size",
    };
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

// Keep the existing entry points for tests and local benchmark scripts.
export function compressImage(
  input: string,
  tools: ToolPaths,
): Promise<CompressionResult> {
  return processImage(input, tools);
}

export function resizeImage(
  input: string,
  targetWidth: number,
  tools: ToolPaths,
): Promise<ResizeResult> {
  return processImage(input, tools, targetWidth);
}

export function getBundledToolPaths(extensionRoot: string): ToolPaths {
  const executableSuffix = process.platform === "win32" ? ".exe" : "";

  return {
    oxipng: path.join(
      extensionRoot,
      "vendor",
      "oxipng",
      `oxipng${executableSuffix}`,
    ),
    jpegtran: path.join(
      extensionRoot,
      "vendor",
      "mozjpeg",
      `jpegtran${executableSuffix}`,
    ),
  };
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB"];
  let value = bytes / 1024;
  let unit = units[0];
  for (let index = 1; index < units.length && value >= 1024; index += 1) {
    value /= 1024;
    unit = units[index];
  }
  return `${value >= 10 ? value.toFixed(1) : value.toFixed(2)} ${unit}`;
}
