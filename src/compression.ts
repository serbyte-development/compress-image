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
import sharp, { type Metadata, type Sharp } from "sharp";
import UPNG from "@upng/upng-js";

// This extension intentionally replaces image files in place. Disable libvips'
// operation cache so later reads of the same path cannot observe stale pixels
// or dimensions from before an atomic replacement.
sharp.cache(false);

const execFileAsync = promisify(execFile);

export const SUPPORTED_EXTENSIONS = new Set([
  ".png",
  ".apng",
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
  compressionMode: "lossless" | "lossy";
  quality: number;
  maxColors: number;
  preserveOriginal: boolean;
}

export const DEFAULT_IMAGE_SETTINGS: Readonly<ImageSettings> = {
  compressionMode: "lossless",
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
      settings.compressionMode === "lossy" ? "lossy" : "lossless",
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
  isApng: boolean;
  pages: number;
  pageHeight: number | null;
  loop: number | null;
  delay: readonly number[];
  orientation: number | null;
  density: number | null;
  hasAlpha: boolean;
  pixelHash: string;
  metadataHashes: Record<string, string | null>;
}

export class UnsupportedImageError extends Error {}
export class UnsafeOptimizationError extends Error {}

function orientationSwapsDimensions(orientation: number | null): boolean {
  return orientation !== null && orientation >= 5 && orientation <= 8;
}

function displayDimensions(snapshot: ImageSnapshot): {
  width: number;
  height: number;
} {
  const frameHeight =
    snapshot.pages > 1 && snapshot.pageHeight
      ? snapshot.pageHeight
      : snapshot.height;

  return orientationSwapsDimensions(snapshot.orientation)
    ? { width: frameHeight, height: snapshot.width }
    : { width: snapshot.width, height: frameHeight };
}

function sha256(data: Buffer | string): string {
  return createHash("sha256").update(data).digest("hex");
}

function metadataBufferHash(value: Buffer | undefined): string | null {
  return value ? sha256(value) : null;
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

function formatForExtension(extension: string): ImageFormat | undefined {
  switch (extension.toLowerCase()) {
    case ".png":
    case ".apng":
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

function metadataIdentity(
  metadata: Metadata,
): Omit<ImageSnapshot, "pixelHash"> {
  return {
    format: metadata.format ?? "unknown",
    width: metadata.width ?? 0,
    height: metadata.height ?? 0,
    isApng: false,
    pages: metadata.pages ?? 1,
    pageHeight: metadata.pageHeight ?? null,
    loop: metadata.loop ?? null,
    delay: metadata.delay ?? [],
    orientation: metadata.orientation ?? null,
    density: metadata.density ?? null,
    hasAlpha: metadata.hasAlpha ?? false,
    metadataHashes: {
      icc: metadataBufferHash(metadata.icc),
      exif: metadataBufferHash(metadata.exif),
      iptc: metadataBufferHash(metadata.iptc),
      xmp: metadataBufferHash(metadata.xmp),
    },
  };
}

async function snapshotPngPixels(filePath: string): Promise<{
  pixelHash: string;
  isApng: boolean;
  pages: number;
  pageHeight: number;
  loop: number | null;
  delay: readonly number[];
  controlsHash: string | null;
}> {
  const source = await readFile(filePath);
  const arrayBuffer = source.buffer.slice(
    source.byteOffset,
    source.byteOffset + source.byteLength,
  );
  const decoded = UPNG.decode(arrayBuffer);
  const frames = UPNG.toRGBA8(decoded);
  const pixels = Buffer.concat(frames.map((frame) => Buffer.from(frame)));
  const frameControls = decoded.frames.map((frame) => ({
    rect: frame.rect,
    delay: frame.delay,
    dispose: frame.dispose,
    blend: frame.blend,
  }));

  return {
    pixelHash: sha256(
      Buffer.concat([
        Buffer.from(`${decoded.width}x${decoded.height}x${frames.length}:`),
        pixels,
      ]),
    ),
    isApng: decoded.tabs.acTL !== undefined,
    pages: frames.length,
    pageHeight: decoded.height,
    loop: decoded.tabs.acTL?.num_plays ?? null,
    delay:
      decoded.frames.length > 0
        ? decoded.frames.map((frame) => frame.delay)
        : [],
    controlsHash:
      decoded.frames.length > 0 ? sha256(JSON.stringify(frameControls)) : null,
  };
}

async function renderHash(
  filePath: string,
  format: ImageFormat,
): Promise<string> {
  const { data, info } = await sharp(filePath, {
    animated: format === "gif" || format === "png",
  })
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });

  return sha256(
    Buffer.concat([
      Buffer.from(`${info.width}x${info.height}x${info.channels}:`),
      data,
    ]),
  );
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

  if (
    format === "webp" &&
    webpEncoding(await readFile(filePath)) === "animated"
  ) {
    throw new UnsupportedImageError("Animated WebP is not supported yet");
  }
  let metadata: Metadata;
  try {
    metadata = await sharp(filePath, {
      animated: format === "gif" || format === "png",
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
  const identity = metadataIdentity(metadata);
  if (!identity.width || !identity.height) {
    throw new UnsafeOptimizationError("Could not determine image dimensions");
  }

  const pngSnapshot =
    format === "png" ? await snapshotPngPixels(filePath) : undefined;
  const pixelHash =
    pngSnapshot?.pixelHash ?? (await renderHash(filePath, format));

  return {
    ...identity,
    isApng: pngSnapshot?.isApng ?? false,
    pages: pngSnapshot?.pages ?? identity.pages,
    pageHeight: pngSnapshot?.pageHeight ?? identity.pageHeight,
    loop: pngSnapshot?.loop ?? identity.loop,
    delay: pngSnapshot?.delay ?? identity.delay,
    metadataHashes: {
      ...identity.metadataHashes,
      apngControls: pngSnapshot?.controlsHash ?? null,
    },
    pixelHash,
  };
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
): Promise<string[]> {
  const source = await readFile(input);
  const isInterlaced =
    source.length > 28 &&
    source
      .subarray(0, 8)
      .equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) &&
    source.subarray(12, 16).toString("ascii") === "IHDR" &&
    source[28] === 1;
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

async function metadataPreservingSharp(
  input: string,
  animated = false,
): Promise<{ metadata: Metadata; pipeline: Sharp }> {
  const metadata = await sharp(input, { animated }).metadata();
  let pipeline = sharp(input, { animated });
  if (metadata.icc) pipeline = pipeline.keepIccProfile();
  if (metadata.exif) pipeline = pipeline.keepExif();
  if (metadata.xmp) pipeline = pipeline.keepXmp();
  return { metadata, pipeline };
}

async function optimizeWebp(input: string, tempDir: string): Promise<string[]> {
  const output = path.join(tempDir, "webp-lossless.webp");
  const { pipeline } = await metadataPreservingSharp(input);
  await pipeline
    .webp({ lossless: true, effort: 6, exact: true })
    .toFile(output);
  return [output];
}

async function optimizeGif(input: string, tempDir: string): Promise<string[]> {
  const output = path.join(tempDir, "gif-sharp.gif");
  const { metadata, pipeline } = await metadataPreservingSharp(input, true);
  await pipeline
    .gif({
      effort: 7,
      reuse: true,
      dither: 1,
      interFrameMaxError: 0,
      interPaletteMaxError: 0,
      keepDuplicateFrames: true,
      loop: metadata.loop,
      delay: metadata.delay,
    })
    .toFile(output);
  return [output];
}

async function optimizeAvif(input: string, tempDir: string): Promise<string[]> {
  const output = path.join(tempDir, "avif-lossless.avif");
  const { metadata, pipeline } = await metadataPreservingSharp(input);

  await pipeline
    .avif({ lossless: true, effort: 4, bitdepth: avifBitdepth(metadata) })
    .toFile(output);
  return [output];
}

async function buildCandidates(
  input: string,
  format: ImageFormat,
  tempDir: string,
  tools: ToolPaths,
): Promise<string[]> {
  switch (format) {
    case "png":
      return optimizePng(input, tempDir, tools.oxipng);
    case "jpeg":
      return optimizeJpeg(input, tempDir, tools.jpegtran);
    case "webp":
      return optimizeWebp(input, tempDir);
    case "gif":
      return optimizeGif(input, tempDir);
    case "avif":
      return optimizeAvif(input, tempDir);
  }
}

async function transformValidationFailures(
  input: string,
  output: string,
  before: ImageSnapshot,
  after: ImageSnapshot,
  targetWidth: number,
  checkPaletteAlpha: boolean,
): Promise<string[]> {
  const beforeDimensions = displayDimensions(before);
  const afterDimensions = displayDimensions(after);
  const expectedHeight = Math.max(
    1,
    Math.round(
      (beforeDimensions.height * targetWidth) / beforeDimensions.width,
    ),
  );
  const failures: string[] = [];

  if (before.format !== after.format) failures.push("format");
  if (afterDimensions.width !== targetWidth) failures.push("width");
  if (afterDimensions.height !== expectedHeight) failures.push("aspect ratio");
  if (before.pages !== after.pages) failures.push("frame count");
  if (before.loop !== after.loop) failures.push("loop");
  if (JSON.stringify(before.delay) !== JSON.stringify(after.delay)) {
    failures.push("frame timing");
  }
  // Palette encoders may remove an unused opaque alpha channel. Compare
  // actual transparency when the channel changes or colors are reduced.
  if (
    before.hasAlpha !== after.hasAlpha ||
    (checkPaletteAlpha && before.hasAlpha)
  ) {
    const [beforeOpaque, afterOpaque] = await Promise.all([
      before.hasAlpha
        ? sharp(input, { animated: before.pages > 1 })
            .stats()
            .then((stats) => stats.isOpaque)
        : true,
      after.hasAlpha
        ? sharp(output, { animated: after.pages > 1 })
            .stats()
            .then((stats) => stats.isOpaque)
        : true,
    ]);
    if (beforeOpaque !== afterOpaque) failures.push("alpha");
  }
  return failures;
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

async function conversionValidationFailures(
  input: string,
  before: ImageSnapshot,
  after: ImageSnapshot,
  targetFormat: ImageFormat,
): Promise<string[]> {
  const original = displayDimensions(before);
  const converted = displayDimensions(after);
  const failures: string[] = [];
  if (
    original.width !== converted.width ||
    original.height !== converted.height
  ) {
    failures.push("dimensions");
  }
  if (after.pages !== 1 || after.isApng) failures.push("frame count");
  if (targetFormat === "jpeg" && after.hasAlpha) failures.push("alpha");
  if (
    targetFormat !== "jpeg" &&
    targetFormat !== "gif" &&
    before.hasAlpha &&
    !after.hasAlpha &&
    !(await sharp(input).stats()).isOpaque
  ) {
    failures.push("transparency");
  }
  return failures;
}

async function createEncodedImage(
  input: string,
  output: string,
  format: ImageFormat,
  originalSnapshot: ImageSnapshot,
  targetWidth: number | undefined,
  quality: number | null,
  converting: boolean,
  maxColors: number,
  normalizeIcc = converting,
): Promise<void> {
  let pipeline = sharp(input, {
    animated: !converting && (format === "gif" || format === "png"),
  });

  // Bake EXIF orientation into static-image pixels before transformation.
  if (converting || format !== "gif") {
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

  if (converting && originalSnapshot.hasAlpha) {
    // GIF uses binary alpha. If every visible pixel is below its alpha
    // threshold, flatten instead of producing an entirely invisible image.
    const maxAlpha =
      format === "gif"
        ? ((await sharp(input).stats()).channels.at(-1)?.max ?? 0)
        : 0;
    if (
      format === "jpeg" ||
      (format === "gif" && maxAlpha > 0 && maxAlpha < 128)
    ) {
      pipeline = pipeline.flatten({
        background: await conversionBackground(input),
      });
    }
  }

  if (originalSnapshot.metadataHashes.icc !== null) {
    pipeline = normalizeIcc
      ? pipeline.withIccProfile("srgb")
      : pipeline.keepIccProfile();
  }
  if (originalSnapshot.metadataHashes.xmp !== null) {
    pipeline = pipeline.keepXmp();
  }

  switch (format) {
    case "png":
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
        effort: 6,
        exact: true,
      });
      break;
    case "gif":
      pipeline = pipeline.gif({
        effort: 10,
        colours: maxColors || 256,
        ...(maxColors > 0 ? { reuse: false } : {}),
        dither: 1,
        interFrameMaxError: 0,
        keepDuplicateFrames: true,
        loop: originalSnapshot.loop ?? undefined,
        delay:
          originalSnapshot.delay.length > 0
            ? [...originalSnapshot.delay]
            : undefined,
      });
      break;
    case "avif":
      const metadata = await sharp(input).metadata();
      pipeline = pipeline.avif({
        lossless: quality === null,
        ...(quality === null ? {} : { quality }),
        effort: 4,
        bitdepth: avifBitdepth(metadata),
      });
      break;
  }

  await pipeline.toFile(output);

  // An encoder can drop an incompatible source profile, such as grayscale
  // ICC when writing an RGB JPEG. Retry with a color-managed sRGB conversion
  // from the original pixels instead of rejecting a valid resize.
  if (
    !normalizeIcc &&
    originalSnapshot.metadataHashes.icc !== null &&
    metadataBufferHash((await sharp(output).metadata()).icc) !==
      originalSnapshot.metadataHashes.icc
  ) {
    await createEncodedImage(
      input,
      output,
      format,
      originalSnapshot,
      targetWidth,
      quality,
      converting,
      maxColors,
      true,
    );
  }
}

async function resizeQualities(
  input: string,
  format: ImageFormat,
): Promise<readonly (number | null)[]> {
  // Prefer the highest quality that fits the source file's byte budget.
  // Always encode from the original, never from an earlier lossy attempt.
  const fallback = [90, 85, 80];
  if (format === "jpeg") return [95, ...fallback];
  if (format === "webp") {
    return webpEncoding(await readFile(input)) === "lossy"
      ? fallback
      : [null, ...fallback];
  }
  // Sharp does not expose AVIF lossless/lossy identity; prefer lossless first.
  if (format === "avif") return [null, ...fallback];
  return [null];
}

async function chooseSmallestValidCandidate(
  candidates: readonly string[],
  format: ImageFormat,
  originalSnapshot: ImageSnapshot,
  originalBytes: number,
): Promise<{ path: string; bytes: number } | undefined> {
  let best: { path: string; bytes: number } | undefined;

  for (const candidate of candidates) {
    const candidateStat = await stat(candidate);
    if (candidateStat.size >= originalBytes) continue;

    const candidateSnapshot = await snapshotImage(candidate, format);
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

  const originalSnapshot = await snapshotImage(input, format);

  if (targetFormat !== undefined) {
    if (!IMAGE_FORMATS.includes(targetFormat)) {
      throw new UnsupportedImageError(
        `Unsupported target format: ${targetFormat}`,
      );
    }
    if (originalSnapshot.isApng || originalSnapshot.pages > 1) {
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

  if (
    targetWidth !== undefined &&
    format === "png" &&
    originalSnapshot.isApng
  ) {
    throw new UnsupportedImageError(
      "APNG resize is not supported yet; Compress remains available",
    );
  }

  const originalDimensions = displayDimensions(originalSnapshot);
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

  const tempDir = await mkdtemp(
    path.join(path.dirname(input), ".compress-image-"),
  );

  try {
    const outputFormat = targetFormat ?? format;
    const lossy = preferences.compressionMode === "lossy";
    // Sharp's palette encoders use power-of-two capacities. Round down to
    // guarantee the configured ceiling, including for non-power-of-two values.
    const maxColors =
      lossy &&
      preferences.maxColors > 0 &&
      (outputFormat === "png" || outputFormat === "gif")
        ? 2 ** Math.floor(Math.log2(preferences.maxColors))
        : 0;
    const usesQuality =
      outputFormat === "jpeg" ||
      outputFormat === "webp" ||
      outputFormat === "avif";
    const lossyCompress =
      target === undefined &&
      lossy &&
      !originalSnapshot.isApng &&
      (usesQuality ||
        (maxColors > 0 && (format === "png" || format === "gif")));
    const needsEncoding = target !== undefined || lossyCompress;
    const qualities =
      lossy && usesQuality
        ? [preferences.quality]
        : targetWidth === undefined
          ? [null]
          : await resizeQualities(input, format);
    // Sharp's WebP, GIF and AVIF encoders already optimize transformed output.
    const needsOptimizer =
      !needsEncoding || outputFormat === "png" || outputFormat === "jpeg";
    // Explicit conversion may grow; in-place operations may never grow.
    const maxBytes =
      targetFormat !== undefined
        ? Infinity
        : originalStat.size - (targetWidth === undefined ? 1 : 0);
    for (const quality of qualities) {
      let workingPath = input;
      let workingBytes = originalStat.size;
      let workingSnapshot = originalSnapshot;
      const attemptDir = await mkdtemp(path.join(tempDir, "attempt-"));

      if (needsEncoding) {
        workingPath = path.join(
          attemptDir,
          `encoded.${outputFormat === "jpeg" ? "jpg" : outputFormat}`,
        );
        await createEncodedImage(
          input,
          workingPath,
          outputFormat,
          originalSnapshot,
          targetWidth,
          quality,
          targetFormat !== undefined,
          maxColors,
        );
        workingBytes = (await stat(workingPath)).size;

        if (!needsOptimizer && workingBytes > maxBytes) {
          await rm(attemptDir, { recursive: true, force: true });
          continue;
        }

        workingSnapshot = await snapshotImage(workingPath, outputFormat);
        const failures =
          targetFormat === undefined
            ? await transformValidationFailures(
                input,
                workingPath,
                originalSnapshot,
                workingSnapshot,
                targetWidth ?? originalDimensions.width,
                maxColors > 0,
              )
            : await conversionValidationFailures(
                input,
                originalSnapshot,
                workingSnapshot,
                outputFormat,
              );
        if (failures.length > 0) {
          throw new UnsafeOptimizationError(
            `Encoded output failed validation: ${failures.join(", ")}`,
          );
        }
      }

      const optimized = needsOptimizer
        ? await chooseSmallestValidCandidate(
            await buildCandidates(workingPath, outputFormat, attemptDir, tools),
            outputFormat,
            workingSnapshot,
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

      const resizedDimensions = displayDimensions(workingSnapshot);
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
