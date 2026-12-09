import assert from "node:assert/strict";
import {
  copyFile,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import sharp from "sharp";
import {
  getBundledToolPaths,
  IMAGE_FORMATS,
  processImage,
  snapshotImage,
  type ImageFormat,
} from "../src/compression.js";

const tools = getBundledToolPaths(process.cwd());
const fixtures = path.resolve("test/fixtures");

async function withTempDir(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "compress-image-convert-"));
  try {
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function extension(format: ImageFormat): string {
  return format === "jpeg" ? "jpg" : format;
}

async function makeSource(dir: string, format: ImageFormat): Promise<string> {
  const file = path.join(dir, "image." + extension(format));
  const width = 48;
  const height = 32;
  const pixels = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 3;
      pixels[i] = (x * 7) % 256;
      pixels[i + 1] = (y * 9) % 256;
      pixels[i + 2] = ((x + y) * 5) % 256;
    }
  }
  await sharp(pixels, { raw: { width, height, channels: 3 } })
    .toFormat(format)
    .toFile(file);
  return file;
}

for (const sourceFormat of IMAGE_FORMATS) {
  for (const targetFormat of IMAGE_FORMATS) {
    if (sourceFormat === targetFormat) continue;
    test(
      "converts " +
        sourceFormat +
        " to " +
        targetFormat +
        " and preserves the source",
      async () => {
        await withTempDir(async (dir) => {
          const source = await makeSource(dir, sourceFormat);
          const original = await readFile(source);

          const result = await processImage(source, tools, targetFormat);
          const output = await snapshotImage(result.outputPath, targetFormat);

          assert.equal(result.status, "converted");
          assert.equal(result.sourceFormat, sourceFormat);
          assert.equal(result.format, targetFormat);
          assert.equal(
            result.outputPath,
            path.join(dir, "image." + extension(targetFormat)),
          );
          assert.equal(output.width, 48);
          assert.equal(output.height, 32);
          assert.equal(output.pages, 1);
          assert.equal(
            result.convertedBytes,
            (await stat(result.outputPath)).size,
          );
          assert.deepEqual(await readFile(source), original);
          assert.equal((await readdir(dir)).length, 2);
        });
      },
    );
  }
}

async function makeTransparentImage(
  dir: string,
  foreground: readonly [number, number, number],
  partial = false,
): Promise<string> {
  const file = path.join(dir, "transparent.png");
  const width = 96;
  const height = 96;
  const data = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      // Deliberately white hidden RGB tests that the background decision
      // uses visible pixels only.
      data[i] = data[i + 1] = data[i + 2] = 255;
      if (x >= 24 && x < 72 && y >= 24 && y < 72) {
        data[i] = foreground[0];
        data[i + 1] = foreground[1];
        data[i + 2] = foreground[2];
        data[i + 3] = partial && x < 48 ? 160 : 255;
      }
    }
  }
  await sharp(data, { raw: { width, height, channels: 4 } })
    .png()
    .toFile(file);
  return file;
}

for (const [foreground, matte] of [
  [[255, 255, 255], 0],
  [[30, 40, 50], 255],
] as const) {
  test(
    "JPEG conversion chooses a " +
      (matte === 0 ? "black" : "white") +
      " background",
    async () => {
      await withTempDir(async (dir) => {
        const source = await makeTransparentImage(dir, foreground);
        const original = await readFile(source);
        const result = await processImage(source, tools, "jpeg");
        const { data, info } = await sharp(result.outputPath)
          .removeAlpha()
          .raw()
          .toBuffer({ resolveWithObject: true });
        const corner = (4 * info.width + 4) * info.channels;
        const center = (48 * info.width + 48) * info.channels;
        for (let channel = 0; channel < 3; channel++) {
          assert.ok(Math.abs(data[corner + channel]! - matte) <= 5);
          assert.ok(
            Math.abs(data[center + channel]! - foreground[channel]!) <= 8,
          );
        }
        assert.equal(
          (await sharp(result.outputPath).metadata()).hasAlpha,
          false,
        );
        assert.deepEqual(await readFile(source), original);
      });
    },
  );
}

for (const format of ["webp", "avif", "gif"] as const) {
  test(
    "conversion to " + format + " preserves supported transparency",
    async () => {
      await withTempDir(async (dir) => {
        const source = await makeTransparentImage(dir, [30, 80, 140], true);
        const original = await readFile(source);
        const result = await processImage(source, tools, format);
        const { data, info } = await sharp(result.outputPath)
          .ensureAlpha()
          .raw()
          .toBuffer({ resolveWithObject: true });
        assert.equal(data[(4 * info.width + 4) * info.channels + 3], 0);
        const partial = data[(48 * info.width + 36) * info.channels + 3];
        assert.equal(partial, format === "gif" ? 255 : 160);
        assert.equal(data[(48 * info.width + 60) * info.channels + 3], 255);
        assert.deepEqual(await readFile(source), original);
      });
    },
  );
}

test("GIF conversion preserves a faint image that would become fully transparent", async () => {
  await withTempDir(async (dir) => {
    const source = path.join(dir, "faint.png");
    await sharp({
      create: {
        width: 32,
        height: 32,
        channels: 4,
        background: { r: 255, g: 255, b: 255, alpha: 0.25 },
      },
    })
      .png()
      .toFile(source);
    const original = await readFile(source);
    const result = await processImage(source, tools, "gif");
    const pixel = await sharp(result.outputPath).ensureAlpha().raw().toBuffer();
    assert.equal(pixel[3], 255);
    assert.ok(pixel[0]! >= 55 && pixel[0]! <= 75);
    assert.deepEqual(await readFile(source), original);
  });
});

test("conversion respects displayed EXIF orientation and strips stale EXIF", async () => {
  await withTempDir(async (dir) => {
    const source = path.join(dir, "oriented.jpg");
    await copyFile(path.join(fixtures, "jpeg/oriented-exif.jpg"), source);
    const original = await readFile(source);
    const result = await processImage(source, tools, "png");
    const output = await sharp(result.outputPath).metadata();
    assert.equal(output.width, 450);
    assert.equal(output.height, 800);
    assert.equal(output.orientation, undefined);
    assert.equal(output.exif, undefined);
    assert.deepEqual(await readFile(source), original);
  });
});

test("conversion applies mirrored EXIF orientations through Sharp", async () => {
  await withTempDir(async (dir) => {
    const base = await makeSource(dir, "jpeg");
    for (const orientation of [2, 4, 5, 7]) {
      const source = path.join(dir, `mirror-${orientation}.jpg`);
      await sharp(base).withMetadata({ orientation }).jpeg().toFile(source);
      const original = await readFile(source);
      const expected = await sharp(source)
        .autoOrient()
        .ensureAlpha()
        .raw()
        .toBuffer({ resolveWithObject: true });
      const result = await processImage(source, tools, "webp", {
        compressionMode: "lossless",
      });
      const actual = await sharp(result.outputPath)
        .ensureAlpha()
        .raw()
        .toBuffer({ resolveWithObject: true });
      assert.equal(actual.info.width, expected.info.width);
      assert.equal(actual.info.height, expected.info.height);
      assert.deepEqual(actual.data, expected.data);
      assert.equal((await sharp(result.outputPath).metadata()).exif, undefined);
      assert.deepEqual(await readFile(source), original);
    }
  });
});

test("conversion allows a larger result and avoids existing filenames", async () => {
  await withTempDir(async (dir) => {
    const source = path.join(dir, "photo.jpg");
    const raw = Buffer.alloc(128 * 128 * 3);
    let state = 1234;
    for (let i = 0; i < raw.length; i++) {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      raw[i] = state >>> 24;
    }
    await sharp(raw, { raw: { width: 128, height: 128, channels: 3 } })
      .jpeg({ quality: 20 })
      .toFile(source);
    const original = await readFile(source);
    const existing = path.join(dir, "photo.png");
    const existing2 = path.join(dir, "photo-2.png");
    await writeFile(existing, "existing file");
    await writeFile(existing2, "another existing file");
    const result = await processImage(source, tools, "png");
    assert.equal(result.outputPath, path.join(dir, "photo-3.png"));
    assert.ok(result.convertedBytes > original.length);
    assert.equal(await readFile(existing, "utf8"), "existing file");
    assert.equal(await readFile(existing2, "utf8"), "another existing file");
    assert.deepEqual(await readFile(source), original);
  });
});

for (const fixture of [
  "apng/animated.apng",
  "gif/animated.gif",
  "webp/animated.webp",
  "avif/sequence.avif",
  "avif/multi-image.avif",
]) {
  test(
    "conversion rejects " + fixture + " without modifying files",
    async () => {
      await withTempDir(async (dir) => {
        const source = path.join(dir, path.basename(fixture));
        await copyFile(path.join(fixtures, fixture), source);
        const original = await readFile(source);
        await assert.rejects(
          () => processImage(source, tools, "jpeg"),
          /not supported|unsupported/i,
        );
        assert.deepEqual(await readFile(source), original);
        assert.deepEqual(await readdir(dir), [path.basename(source)]);
      });
    },
  );
}

test("same-format conversion leaves the source unchanged", async () => {
  await withTempDir(async (dir) => {
    const source = await makeSource(dir, "png");
    const original = await readFile(source);
    await assert.rejects(
      () => processImage(source, tools, "png"),
      /already PNG/,
    );
    assert.deepEqual(await readFile(source), original);
    assert.deepEqual(await readdir(dir), ["image.png"]);
  });
});

for (const target of ["png", "jpeg"] as const) {
  test(
    "native " + target + " optimizer failure leaves no converted file",
    async () => {
      await withTempDir(async (dir) => {
        const source = await makeSource(dir, "webp");
        const original = await readFile(source);
        const missing = path.join(dir, "missing");
        await assert.rejects(() =>
          processImage(source, { oxipng: missing, jpegtran: missing }, target),
        );
        assert.deepEqual(await readFile(source), original);
        assert.deepEqual(await readdir(dir), ["image.webp"]);
      });
    },
  );
}
