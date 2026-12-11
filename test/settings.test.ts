import assert from "node:assert/strict";
import { copyFile, mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import sharp from "sharp";
import {
  DEFAULT_IMAGE_SETTINGS,
  getBundledToolPaths,
  normalizeImageSettings,
  processImage,
  snapshotImage,
  snapshotsMatch,
  type ImageFormat,
} from "../src/compression.js";

const tools = getBundledToolPaths(process.cwd());
const fixtures = path.resolve("test/fixtures");

async function withTempDir(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "compress-image-settings-"));
  try {
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function makeImage(
  dir: string,
  format: ImageFormat,
  alpha = false,
): Promise<string> {
  const width = 128;
  const height = 128;
  const channels = alpha ? 4 : 3;
  const raw = Buffer.alloc(width * height * channels);
  let state = 1234;
  for (let i = 0; i < raw.length; i += channels) {
    for (let channel = 0; channel < 3; channel++) {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      raw[i + channel] = state >>> 24;
    }
    if (alpha) raw[i + 3] = i < raw.length / 2 ? 0 : 255;
  }
  const file = path.join(dir, "image." + (format === "jpeg" ? "jpg" : format));
  const image = sharp(raw, { raw: { width, height, channels } });
  switch (format) {
    case "png":
      await image.png({ compressionLevel: 0 }).toFile(file);
      break;
    case "jpeg":
      await image
        .jpeg({ quality: 100, chromaSubsampling: "4:4:4" })
        .toFile(file);
      break;
    case "gif":
      await image.gif({ colours: 256 }).toFile(file);
      break;
    case "webp":
      await image.webp({ lossless: true }).toFile(file);
      break;
    case "avif":
      await image.avif({ lossless: true }).toFile(file);
      break;
  }
  return file;
}

async function countColors(file: string): Promise<number> {
  const { data, info } = await sharp(file)
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const colors = new Set<number>();
  for (let i = 0; i < data.length; i += info.channels)
    colors.add(data.readUInt32BE(i));
  return colors.size;
}

test("settings defaults agree with the VS Code manifest and invalid values fall back", async () => {
  const manifest = JSON.parse(await readFile("package.json", "utf8"));
  const props = manifest.contributes.configuration.properties;
  assert.equal(Object.keys(props).length, 4);
  for (const [key, value] of Object.entries(DEFAULT_IMAGE_SETTINGS)) {
    assert.equal(props["compressImage." + key].default, value);
    assert.equal(props["compressImage." + key].scope, "resource");
  }
  assert.deepEqual(normalizeImageSettings(), DEFAULT_IMAGE_SETTINGS);
  assert.deepEqual(
    normalizeImageSettings({ quality: 0, maxColors: 1 }),
    DEFAULT_IMAGE_SETTINGS,
  );
  assert.deepEqual(
    normalizeImageSettings({ quality: 101, maxColors: 257 }),
    DEFAULT_IMAGE_SETTINGS,
  );
  assert.equal(normalizeImageSettings({ maxColors: 7 }).maxColors, 7);
  assert.equal(normalizeImageSettings().compressionMode, "lossy");
  assert.equal(normalizeImageSettings().quality, 90);
  for (const compressionMode of ["auto", "lossless", "lossy"] as const) {
    assert.equal(
      normalizeImageSettings({ compressionMode }).compressionMode,
      compressionMode,
    );
  }
});

for (const format of ["jpeg", "webp", "avif"] as const) {
  test(
    "default " +
      format +
      " compression uses quality 90 and preserves the original",
    async (t) => {
      await withTempDir(async (dir) => {
        const file = await makeImage(dir, format);
        const original = await readFile(file);
        const encode = t.mock.method(sharp.prototype, format);
        const result = await processImage(file, tools);
        assert.equal(encode.mock.callCount(), 1);
        assert.equal(encode.mock.calls[0]?.arguments[0]?.quality, 90);
        assert.equal(result.status, "compressed");
        assert.ok(result.optimizedBytes < original.length);
        assert.ok(result.originalBackupPath);
        assert.deepEqual(await readFile(result.originalBackupPath), original);
        const metadata = await sharp(file).metadata();
        assert.equal(metadata.width, 128);
        assert.equal(metadata.height, 128);
      });
    },
  );
}

for (const format of ["jpeg", "webp", "avif"] as const) {
  test(
    "lossy quality applies to " +
      format +
      " compression and preserves dimensions",
    async () => {
      await withTempDir(async (dir) => {
        const file = await makeImage(dir, format);
        const before = await snapshotImage(file, format);
        const original = await readFile(file);
        const result = await processImage(file, tools, undefined, {
          compressionMode: "lossy",
          quality: 20,
          preserveOriginal: false,
        });
        assert.equal(result.status, "compressed");
        assert.equal(result.originalBackupPath, null);
        assert.ok(result.optimizedBytes < original.length);
        const after = await snapshotImage(file, format);
        assert.equal(after.width, before.width);
        assert.equal(after.height, before.height);
        assert.notEqual(after.pixelHash, before.pixelHash);
        assert.deepEqual(await readdir(dir), [path.basename(file)]);
      });
    },
  );
}

for (const format of ["png", "gif"] as const) {
  test(
    "lossy max colors caps " + format + " and preserves transparency",
    async () => {
      await withTempDir(async (dir) => {
        const file = await makeImage(dir, format, true);
        const original = await readFile(file);
        assert.ok((await countColors(file)) > 7);
        const result = await processImage(file, tools, undefined, {
          compressionMode: "lossy",
          maxColors: 7,
        });
        assert.equal(result.status, "compressed");
        assert.ok(result.originalBackupPath);
        assert.deepEqual(await readFile(result.originalBackupPath), original);
        assert.ok((await countColors(file)) <= 7);
        assert.equal((await sharp(file).stats()).isOpaque, false);
      });
    },
  );
}

test("lossy palette compression accepts an unused opaque alpha channel", async () => {
  await withTempDir(async (dir) => {
    const file = path.join(dir, "opaque.png");
    await sharp({
      create: {
        width: 128,
        height: 128,
        channels: 4,
        background: { r: 13, g: 28, b: 200, alpha: 1 },
      },
    })
      .png({ compressionLevel: 0 })
      .toFile(file);
    const result = await processImage(file, tools, undefined, {
      compressionMode: "lossy",
      maxColors: 4,
    });
    assert.equal(result.status, "compressed");
    assert.equal((await sharp(file).stats()).isOpaque, true);
  });
});

test("lossless ignores configured quality and max colors", async () => {
  await withTempDir(async (dir) => {
    const file = await makeImage(dir, "png");
    const before = await snapshotImage(file, "png");
    const result = await processImage(file, tools, undefined, {
      compressionMode: "lossless",
      quality: 1,
      maxColors: 2,
    });
    assert.equal(result.status, "compressed");
    assert.ok(snapshotsMatch(before, await snapshotImage(file, "png")));
    assert.ok((await countColors(file)) > 2);

    const converted = await processImage(file, tools, "webp", {
      compressionMode: "lossless",
      quality: 1,
    });
    assert.equal(
      (await snapshotImage(converted.outputPath, "webp")).width,
      128,
    );
    const rawBefore = await sharp(file).ensureAlpha().raw().toBuffer();
    const rawAfter = await sharp(converted.outputPath)
      .ensureAlpha()
      .raw()
      .toBuffer();
    assert.deepEqual(rawAfter, rawBefore);
  });
});

test("lossy resize applies the color limit and can omit the original sibling", async () => {
  await withTempDir(async (dir) => {
    const file = await makeImage(dir, "png");
    const result = await processImage(file, tools, 64, {
      compressionMode: "lossy",
      maxColors: 4,
      preserveOriginal: false,
    });
    assert.equal(result.status, "resized");
    assert.equal(result.resizedWidth, 64);
    assert.equal(result.originalBackupPath, null);
    assert.ok((await countColors(file)) <= 4);
    assert.deepEqual(await readdir(dir), ["image.png"]);
  });
});

test("lossy conversion applies quality and always preserves the source", async () => {
  await withTempDir(async (dir) => {
    const file = await makeImage(dir, "png");
    const original = await readFile(file);
    const high = await processImage(file, tools, "jpeg", {
      compressionMode: "lossy",
      quality: 95,
      preserveOriginal: false,
    });
    const low = await processImage(file, tools, "jpeg", {
      compressionMode: "lossy",
      quality: 10,
      preserveOriginal: false,
    });
    assert.ok(low.convertedBytes < high.convertedBytes);
    assert.deepEqual(await readFile(file), original);
    assert.deepEqual((await readdir(dir)).sort(), [
      "image-2.jpg",
      "image.jpg",
      "image.png",
    ]);

    const gif = await processImage(file, tools, "gif", {
      compressionMode: "lossy",
      maxColors: 3,
    });
    assert.ok((await countColors(gif.outputPath)) <= 3);
  });
});

test("APNG is rejected even with lossy color settings", async () => {
  await withTempDir(async (dir) => {
    const file = path.join(dir, "animated.png");
    await copyFile(path.join(fixtures, "apng/animated.apng"), file);
    const before = await readFile(file);
    await assert.rejects(
      () =>
        processImage(file, tools, undefined, {
          compressionMode: "lossy",
          maxColors: 2,
        }),
      /Animated PNG/,
    );
    assert.deepEqual(await readFile(file), before);
  });
});
