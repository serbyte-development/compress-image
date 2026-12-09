import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import sharp from "sharp";
import {
  getBundledToolPaths,
  processImage,
  snapshotImage,
  snapshotsMatch,
} from "../src/compression.js";

const tools = getBundledToolPaths(process.cwd());

async function withTempDir(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "compress-image-format-"));
  try {
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function make16BitPng(file: string, offset = 0): Promise<void> {
  const width = 512;
  const height = 256;
  const pixels = new Uint16Array(width * height * 3);
  for (let i = 0; i < pixels.length; i += 3) {
    // Include low-order sample bits that cannot be represented in 8-bit RGB.
    pixels[i] = ((i * 7) % 32768) * 2 + offset;
    pixels[i + 1] = ((i * 13) % 32768) * 2 + offset;
    pixels[i + 2] = ((i * 29) % 32768) * 2 + offset;
  }
  await sharp(pixels, { raw: { width, height, channels: 3 } })
    .toColourspace("rgb16")
    .png({ compressionLevel: 0 })
    .toFile(file);
}

test("16-bit PNG compression preserves full sample precision", async () => {
  await withTempDir(async (dir) => {
    const file = path.join(dir, "gradient.png");
    await make16BitPng(file);
    const before = await snapshotImage(file);
    const result = await processImage(file, tools);
    assert.equal(result.status, "compressed");
    assert.equal((await sharp(file).metadata()).bitsPerSample, 16);
    assert.ok(snapshotsMatch(before, await snapshotImage(file)));
  });
});

test("lossless PNG validation distinguishes low-order sample differences", async () => {
  await withTempDir(async (dir) => {
    const first = path.join(dir, "first.png");
    const second = path.join(dir, "second.png");
    await make16BitPng(first);
    await make16BitPng(second, 1);
    // The low-order changes disappear when decoded to the default 8-bit RGB.
    assert.deepEqual(
      await sharp(first).raw().toBuffer(),
      await sharp(second).raw().toBuffer(),
    );
    assert.equal(
      snapshotsMatch(await snapshotImage(first), await snapshotImage(second)),
      false,
    );
  });
});

for (const mode of ["auto", "lossless"] as const) {
  test(mode + " resize retains 16-bit PNG output", async () => {
    await withTempDir(async (dir) => {
      const file = path.join(dir, "gradient.png");
      await make16BitPng(file);
      const before = await readFile(file);
      const result = await processImage(file, tools, 128, {
        compressionMode: mode,
      });
      assert.equal(result.status, "resized");
      const metadata = await sharp(file).metadata();
      assert.equal(metadata.bitsPerSample, 16);
      assert.equal(metadata.width, 128);
      assert.equal(metadata.height, 64);
      assert.ok((await stat(file)).size <= before.length);
      assert.ok(result.originalBackupPath);
      assert.deepEqual(await readFile(result.originalBackupPath), before);
    });
  });
}

for (const format of ["png", "avif"] as const) {
  test(
    "high-bit-depth faint " + format + " remains visible after GIF conversion",
    async () => {
      await withTempDir(async (dir) => {
        const file = path.join(dir, "faint." + format);
        const pixels = new Uint16Array(32 * 32 * 4);
        for (let i = 0; i < pixels.length; i += 4) {
          pixels[i] = pixels[i + 1] = pixels[i + 2] = 65535;
          pixels[i + 3] = 16384;
        }
        const image = sharp(pixels, {
          raw: { width: 32, height: 32, channels: 4 },
        }).toColourspace("rgb16");
        if (format === "png") await image.png().toFile(file);
        else await image.avif({ bitdepth: 12, lossless: true }).toFile(file);
        assert.equal((await sharp(file).metadata()).depth, "ushort");
        const before = await readFile(file);
        const result = await processImage(file, tools, "gif");
        const rgba = await sharp(result.outputPath)
          .ensureAlpha()
          .raw()
          .toBuffer();
        assert.equal(rgba[3], 255);
        assert.ok(rgba[0]! >= 55 && rgba[0]! <= 75);
        assert.deepEqual(await readFile(file), before);
      });
    },
  );
}

test("CMYK JPEG converts and resizes through sRGB color management", async () => {
  await withTempDir(async (dir) => {
    const file = path.join(dir, "cmyk.jpg");
    await sharp("benchmark/fixtures/jpeg/photo-portrait.jpg")
      .resize(256)
      .withIccProfile("cmyk")
      .toColourspace("cmyk")
      .jpeg({ quality: 95 })
      .toFile(file);
    const before = await readFile(file);
    assert.equal((await sharp(file).metadata()).space, "cmyk");
    const result = await processImage(file, tools, "webp");
    const converted = await sharp(result.outputPath).metadata();
    assert.equal(converted.space, "srgb");
    assert.ok(converted.icc);
    assert.equal(converted.width, 256);
    assert.deepEqual(await readFile(file), before);
    const resized = await processImage(file, tools, 128);
    assert.equal(resized.status, "resized");
    const metadata = await sharp(file).metadata();
    assert.equal(metadata.width, 128);
    assert.equal(metadata.space, "srgb");
    assert.ok(metadata.icc);
  });
});
