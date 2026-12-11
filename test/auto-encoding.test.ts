import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import {
  copyFile,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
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
const photo = path.resolve("benchmark/fixtures/jpeg/photo-portrait.jpg");
const largePhoto = path.resolve("test/fixtures/jpeg/large-lossy-photo.jpg");

async function withTempDir(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "compress-image-auto-"));
  try {
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function webpCodec(file: string): Promise<string> {
  const bytes = await readFile(file);
  for (let offset = 12; offset + 8 <= bytes.length;) {
    const chunk = bytes.toString("ascii", offset, offset + 4);
    if (chunk === "VP8 " || chunk === "VP8L") return chunk;
    const size = bytes.readUInt32LE(offset + 4);
    offset += 8 + size + (size % 2);
  }
  throw new Error("No WebP image chunk");
}

test("Auto converts a real megapixel JPEG to high-quality lossy WebP in one encoding", async (t) => {
  await withTempDir(async (dir) => {
    const input = path.join(dir, "photo.jpg");
    await copyFile(photo, input);
    const original = await readFile(input);
    const before = await sharp(input).metadata();
    const encode = t.mock.method(sharp.prototype, "webp");
    const inspect = t.mock.method(sharp.prototype, "metadata");
    const raw = t.mock.method(sharp.prototype, "raw");
    const result = await processImage(input, tools, "webp", {
      compressionMode: "auto",
    });
    assert.equal(inspect.mock.callCount(), 2);
    assert.equal(raw.mock.callCount(), 0);
    const after = await sharp(result.outputPath).metadata();

    assert.equal(await webpCodec(result.outputPath), "VP8 ");
    assert.equal(encode.mock.callCount(), 1);
    assert.equal(encode.mock.calls[0]?.arguments[0]?.quality, 85);
    assert.equal(encode.mock.calls[0]?.arguments[0]?.effort, 4);
    assert.equal(after.width, before.width);
    assert.equal(after.height, before.height);
    // Catch the multi-fold size explosion of encoding a detailed JPEG losslessly.
    // Allow modest growth because explicit conversion has no strict size budget.
    assert.ok(result.convertedBytes <= original.length * 1.3);
    assert.deepEqual(await readFile(input), original);
  });
});

test(
  "Auto converts the original large photographic regression without size inflation",
  {
    skip: existsSync(largePhoto)
      ? false
      : "Optional local Pexels fixture unavailable",
  },
  async (t) => {
    await withTempDir(async (dir) => {
      const input = path.join(dir, "large-photo.jpg");
      await copyFile(largePhoto, input);
      const original = await readFile(input);
      const encode = t.mock.method(sharp.prototype, "webp");
      const raw = t.mock.method(sharp.prototype, "raw");
      const result = await processImage(input, tools, "webp", {
        compressionMode: "auto",
      });
      assert.equal(encode.mock.callCount(), 1);
      assert.equal(encode.mock.calls[0]?.arguments[0]?.quality, 85);
      assert.equal(encode.mock.calls[0]?.arguments[0]?.effort, 4);
      assert.equal(raw.mock.callCount(), 0);
      assert.equal(await webpCodec(result.outputPath), "VP8 ");
      const after = await sharp(result.outputPath).metadata();
      assert.equal(after.width, 5925);
      assert.equal(after.height, 3334);
      assert.ok(result.convertedBytes < original.length);
      assert.deepEqual(await readFile(input), original);
    });
  },
);

test("Auto retains lossless pixels when converting PNG to WebP", async (t) => {
  await withTempDir(async (dir) => {
    const input = path.join(dir, "photo.png");
    await sharp(photo).resize(256).png().toFile(input);
    const pixels = await sharp(input).ensureAlpha().raw().toBuffer();
    const raw = t.mock.method(sharp.prototype, "raw");
    const result = await processImage(input, tools, "webp", {
      compressionMode: "auto",
      quality: 1,
      maxColors: 2,
    });
    assert.equal(raw.mock.callCount(), 0);
    assert.equal(await webpCodec(result.outputPath), "VP8L");
    assert.deepEqual(
      await sharp(result.outputPath).ensureAlpha().raw().toBuffer(),
      pixels,
    );
  });
});

for (const lossless of [false, true]) {
  test(
    "Auto follows " +
      (lossless ? "lossless" : "lossy") +
      " WebP when converting to AVIF",
    async (t) => {
      await withTempDir(async (dir) => {
        const input = path.join(dir, "photo.webp");
        await sharp(photo)
          .resize(256)
          .webp({ lossless, quality: 90 })
          .toFile(input);
        assert.equal(await webpCodec(input), lossless ? "VP8L" : "VP8 ");
        const original = await readFile(input);
        const encode = t.mock.method(sharp.prototype, "avif");
        const result = await processImage(input, tools, "avif", {
          compressionMode: "auto",
        });
        assert.equal(encode.mock.callCount(), 1);
        assert.equal(encode.mock.calls[0]?.arguments[0]?.lossless, lossless);
        if (!lossless)
          assert.equal(encode.mock.calls[0]?.arguments[0]?.quality, 85);
        assert.equal(
          (await sharp(result.outputPath).metadata()).mediaType,
          "image/avif",
        );
        assert.deepEqual(await readFile(input), original);
      });
    },
  );
}

test("Auto preserves quality for AVIF with unknown lossless identity", async () => {
  await withTempDir(async (dir) => {
    const input = path.join(dir, "photo.avif");
    await sharp(photo).resize(128).avif({ lossless: true }).toFile(input);
    const before = await sharp(input).ensureAlpha().raw().toBuffer();
    const result = await processImage(input, tools, "webp", {
      compressionMode: "auto",
    });
    assert.equal(await webpCodec(result.outputPath), "VP8L");
    assert.deepEqual(
      await sharp(result.outputPath).ensureAlpha().raw().toBuffer(),
      before,
    );
  });
});

test("explicit Lossless overrides default Lossy for a JPEG conversion", async () => {
  await withTempDir(async (dir) => {
    const input = path.join(dir, "photo.jpg");
    await sharp(photo).resize(256).jpeg().toFile(input);
    const before = await sharp(input).ensureAlpha().raw().toBuffer();
    const result = await processImage(input, tools, "webp", {
      compressionMode: "lossless",
      quality: 1,
    });
    assert.equal(await webpCodec(result.outputPath), "VP8L");
    assert.deepEqual(
      await sharp(result.outputPath).ensureAlpha().raw().toBuffer(),
      before,
    );
  });
});

test("explicit Lossy uses the selected quality for a PNG conversion", async () => {
  await withTempDir(async (dir) => {
    const input = path.join(dir, "photo.png");
    await sharp(photo).resize(256).png().toFile(input);
    const result = await processImage(input, tools, "webp", {
      compressionMode: "lossy",
      quality: 60,
    });
    assert.equal(await webpCodec(result.outputPath), "VP8 ");
  });
});

test("Auto compresses an already-lossy WebP without switching to lossless", async (t) => {
  await withTempDir(async (dir) => {
    const input = path.join(dir, "photo.webp");
    await sharp(photo).resize(512).webp({ quality: 100 }).toFile(input);
    const original = await readFile(input);
    const encode = t.mock.method(sharp.prototype, "webp");
    const raw = t.mock.method(sharp.prototype, "raw");
    const result = await processImage(input, tools, undefined, {
      compressionMode: "auto",
    });
    assert.equal(result.status, "compressed");
    assert.ok(result.optimizedBytes < original.length);
    assert.equal(await webpCodec(input), "VP8 ");
    assert.equal(encode.mock.callCount(), 1);
    assert.equal(raw.mock.callCount(), 0);
    assert.equal(encode.mock.calls[0]?.arguments[0]?.lossless, false);
    assert.ok(result.originalBackupPath);
    assert.deepEqual(await readFile(result.originalBackupPath), original);
  });
});

test("exact compression rejects a smaller candidate with altered pixels", async (t) => {
  await withTempDir(async (dir) => {
    const input = path.join(dir, "photo.webp");
    await sharp(photo)
      .resize(256, 256, { fit: "fill" })
      .webp({ lossless: true, effort: 0 })
      .toFile(input);
    const original = await readFile(input);
    const { data, info } = await sharp({
      create: { width: 256, height: 256, channels: 3, background: "black" },
    })
      .webp({ lossless: true })
      .toBuffer({ resolveWithObject: true });
    assert.ok(data.length < original.length);
    t.mock.method(sharp.prototype, "toFile", async (file: string) => {
      await writeFile(file, data);
      return info;
    });
    const raw = t.mock.method(sharp.prototype, "raw");
    const result = await processImage(input, tools, undefined, {
      compressionMode: "lossless",
    });
    assert.equal(raw.mock.callCount(), 2);
    assert.equal(result.status, "unchanged");
    assert.deepEqual(await readFile(input), original);
    assert.deepEqual(await readdir(dir), ["photo.webp"]);
  });
});

test("structural validation rejects a conversion with incorrect dimensions", async (t) => {
  await withTempDir(async (dir) => {
    const input = path.join(dir, "photo.jpg");
    await copyFile(photo, input);
    const original = await readFile(input);
    const { data, info } = await sharp({
      create: { width: 16, height: 16, channels: 3, background: "black" },
    })
      .webp()
      .toBuffer({ resolveWithObject: true });
    t.mock.method(sharp.prototype, "toFile", async (file: string) => {
      await writeFile(file, data);
      return info;
    });
    await assert.rejects(
      () => processImage(input, tools, "webp"),
      /Encoded output failed validation: width/,
    );
    assert.deepEqual(await readFile(input), original);
    assert.deepEqual(await readdir(dir), ["photo.jpg"]);
  });
});

test("structural validation rejects a conversion that drops real transparency", async (t) => {
  await withTempDir(async (dir) => {
    const input = path.join(dir, "transparent.png");
    await sharp({
      create: {
        width: 32,
        height: 32,
        channels: 4,
        background: { r: 200, g: 30, b: 40, alpha: 0.5 },
      },
    })
      .png()
      .toFile(input);
    const original = await readFile(input);
    const { data, info } = await sharp({
      create: { width: 32, height: 32, channels: 3, background: "black" },
    })
      .webp({ lossless: true })
      .toBuffer({ resolveWithObject: true });
    t.mock.method(sharp.prototype, "toFile", async (file: string) => {
      await writeFile(file, data);
      return info;
    });
    await assert.rejects(
      () => processImage(input, tools, "webp"),
      /Encoded output failed validation: alpha/,
    );
    assert.deepEqual(await readFile(input), original);
    assert.deepEqual(await readdir(dir), ["transparent.png"]);
  });
});

test("APNG content rejection requires no pixel decoding", async (t) => {
  await withTempDir(async (dir) => {
    const input = path.join(dir, "animated.png");
    await copyFile(path.resolve("test/fixtures/apng/animated.apng"), input);
    const original = await readFile(input);
    const raw = t.mock.method(sharp.prototype, "raw");
    const encode = t.mock.method(sharp.prototype, "toFile");
    for (const target of [undefined, 256, "webp"] as const) {
      await assert.rejects(
        () => processImage(input, tools, target),
        /Animated PNG/,
      );
    }
    assert.equal(encode.mock.callCount(), 0);
    assert.equal(raw.mock.callCount(), 0);
    assert.deepEqual(await readFile(input), original);
    assert.deepEqual(await readdir(dir), ["animated.png"]);
  });
});

test("Auto keeps an already-small lossy WebP unchanged", async () => {
  await withTempDir(async (dir) => {
    const input = path.join(dir, "photo.webp");
    await sharp(photo).resize(512).webp({ quality: 5 }).toFile(input);
    const original = await readFile(input);
    const result = await processImage(input, tools, undefined, {
      compressionMode: "auto",
    });
    assert.equal(result.status, "unchanged");
    assert.deepEqual(await readFile(input), original);
    assert.deepEqual(await readdir(dir), ["photo.webp"]);
  });
});

test("explicit Lossless compression retains decoded lossy WebP pixels", async () => {
  await withTempDir(async (dir) => {
    const input = path.join(dir, "photo.webp");
    await sharp(photo).resize(256).webp({ quality: 85 }).toFile(input);
    const before = await snapshotImage(input, "webp");
    await processImage(input, tools, undefined, {
      compressionMode: "lossless",
    });
    assert.ok(snapshotsMatch(before, await snapshotImage(input, "webp")));
  });
});

for (const mode of ["auto", "lossless"] as const) {
  test(
    mode +
      " keeps a lossless WebP unchanged when a lossless resize exceeds its byte budget",
    async (t) => {
      await withTempDir(async (dir) => {
        const input = path.join(dir, "checker.webp");
        const width = 599;
        const height = 301;
        const pixels = Buffer.alloc(width * height * 3);
        for (let y = 0; y < height; y++) {
          for (let x = 0; x < width; x++) {
            const i = (y * width + x) * 3;
            const value = ((Math.floor(x / 12) + Math.floor(y / 12)) % 2) * 255;
            pixels.fill(value, i, i + 3);
          }
        }
        await sharp(pixels, { raw: { width, height, channels: 3 } })
          .webp({ lossless: true, effort: 6 })
          .toFile(input);
        const original = await readFile(input);
        const encode = t.mock.method(sharp.prototype, "webp");
        const result = await processImage(input, tools, 512, {
          compressionMode: mode,
        });
        assert.equal(result.status, "unchanged");
        assert.equal(result.reason, "would-increase-size");
        assert.equal(encode.mock.callCount(), 1);
        assert.equal(encode.mock.calls[0]?.arguments[0]?.lossless, true);
        assert.deepEqual(await readFile(input), original);
        assert.deepEqual(await readdir(dir), ["checker.webp"]);
      });
    },
  );
}
