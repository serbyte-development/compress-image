# Compress Image — Agent Guide

This file is the developer and coding-agent source of truth for the repository. Read it before making implementation changes.

## What this extension is

Compress Image is a small VS Code/Cursor extension for local image optimization from the Explorer context menu.

The user can right-click a supported image and choose:

- **Compress Image ▸ Compress**
- **Compress Image ▸ Resize ▸ 256 px / 512 px / 1080 px**
- **Compress Image ▸ Convert to ▸ PNG / JPEG / WebP / GIF / AVIF**

Compress and Resize modify the selected file in place after saving an original backup. Convert to creates a new sibling image while leaving the source unchanged. The extension never uploads images and requires no configuration. Optional preferences live in the native VS Code/Cursor Settings UI.

Supported formats are static PNG, JPEG, static WebP, GIF, and normal static 8/10/12-bit AVIF. APNG (including files named `.png`), animated WebP, and AVIF sequence/multi-image containers are rejected. HEIC is intentionally unsupported.

## Product principles

### Prefer simple over theoretically perfect

Keep the implementation small, understandable, and dependable.

Do not add bespoke parsers, metadata repair systems, precision machinery, or complicated format-specific infrastructure unless the user-visible benefit clearly justifies it.

When a tiny invisible or near-invisible degradation substantially reduces implementation complexity or produces meaningfully better compression, that tradeoff is acceptable.

### High-quality compression

The default compression mode is **Lossy** at quality 90 for JPEG, WebP and AVIF. PNG and GIF compression preserve decoded pixels unless a palette limit is configured. Auto and Lossless remain available for source-aware or exact compression.

Prefer truly lossless optimization when it is straightforward. Existing exact paths such as PNG, JPEG coefficient optimization, WebP, and GIF should remain strict where that strictness is cheap and reliable.

Do not build large amounts of complexity solely to protect obscure representation details that do not materially affect the visible image.

AVIF is the clearest example: normal static 8/10/12-bit AVIF is supported through Sharp. The encoder is asked to preserve source bit depth when practical, but validation intentionally uses the decoded visible image rather than custom full-precision high-bit hashing. Minor invisible normalization is acceptable.

### Compression should produce a real win

The normal **Compress** action replaces the original only when the candidate is smaller and passes the format's validation contract.

Before replacing a file, Compress and Resize save an exact sibling copy named `filename-original.ext`, using `-original-2`, `-original-3`, and so on if a backup already exists. Failed optimization before replacement and no-op operations create no backup. The sibling copy also provides rollback protection during replacement. If Preserve Original is disabled, remove the recovery copy after successful replacement or restoration. Keep it if restoration fails.

Never replace a file with a larger compression or resize result. Resize may retain the same byte count if the dimensions are reduced.

### Keep destructive operations safe

Optimization and resize work in temporary files first. Validate before replacement. Keep the existing backup/restore behavior around in-place replacement.

Do not trade atomic replacement safety for implementation simplicity.

## How it works

All commands use one `processImage` pipeline, with an optional target width or format:

```text
VS Code command
    ↓
identify format / reject unsupported input
    ↓
inspect metadata / choose encoding plan
    ↓
optional Sharp encoding / validate transformations structurally
    ↓
optional native PNG/JPEG optimization
    ↓
exact pixel validation for smaller lossless optimization candidates
    ↓
enforce original byte budget for in-place operations
    ↓
save original sibling backup and replace, or save converted sibling
```

Primary implementation files:

- `src/extension.ts` — VS Code commands, menu interaction, user feedback.
- `src/compression.ts` — format detection, snapshots, resize, optimizers, validation, safe replacement.
- `test/compression.test.ts` — behavioral and regression tests.
- `package.json` — commands, menus, extension metadata, supported Explorer extensions.

## Format strategy

Use the strongest practical existing tool without introducing unnecessary infrastructure.

- **PNG:** OxiPNG `-o 1`. For interlaced PNG, also try deinterlacing and let Sharp's decoded-pixel validation decide whether it is safe. Use Sharp `rgb16` and `raw({ depth: "ushort" })` for 16-bit PNG validation, and preserve 16-bit output in transforms without explicit palette quantization. Do not reintroduce slower OxiPNG levels or Zopfli without benchmark evidence.
- **JPEG:** MozJPEG `jpegtran` progressive `-fastcrush`. Coefficient-level optimization avoids image-sample re-encoding for normal Compress while skipping expensive progressive scan optimization.
- **Static WebP:** Preserve lossless WebP using Sharp lossless effort 6 with `exact: true`. Auto recompresses already-lossy WebP at quality 85 and effort 4, accepting only a smaller validated result.
- **GIF:** Sharp GIF effort 7 with duplicate-frame preservation and frame/timing/loop validation.
- **Static AVIF:** Sharp AVIF lossless effort 4. Use source 8/10/12-bit depth when Sharp reports it. Visible decoded equivalence is sufficient; do not reintroduce custom high-bit precision hashing.

Sharp is the common encoder for WebP/GIF/AVIF, image decoder/metadata layer, and resize implementation. OxiPNG and MozJPEG are the only separate native optimization tools retained because benchmarks showed they still justify their complexity.

## Settings

Use only the native extension configuration contributed in `package.json`, read per image at command execution. Default settings are `compressionMode: lossy`, `quality: 90`, `maxColors: 0`, and `preserveOriginal: true`.

- Auto ignores Quality and Max Colors. It detects lossy JPEG and WebP, uses quality 85 for lossy conversions to JPEG/WebP/AVIF and lossy WebP compression, and keeps JPEG Compress on the exact coefficient-level optimizer. PNG/GIF and lossless WebP preserve their lossless encoding where the destination supports it. Sharp does not expose a reliable AVIF losslessness indicator; treat unknown AVIF encoding as lossless. Do not infer AVIF quantization from file size or introduce a custom AV1 parser.
- Lossless ignores Quality and Max Colors and preserves decoded image quality wherever the format permits it. JPEG/GIF conversions and JPEG resizing still require encoding with their inherent format limitations. Never fall back to lossy WebP or AVIF encoding in explicit Lossless mode.
- Lossy uses the configured quality (1–100) for JPEG, WebP and AVIF, with no automatic reduction below the chosen value. Max Colors (0 for no additional limit, or 2–256) applies to PNG and GIF palettes, including transparency entries. Round down to supported palette capacities.
- Lossy compression (including Auto for known lossy WebP) uses the shared encoding path, preserves displayed dimensions and animation controls, and keeps the original if the validated result is not smaller. It uses the same metadata policy as resizing. Lossy re-encoding can introduce additional degradation; avoid repeatedly recompressing the same image unnecessarily.
- Preserve Original controls persistent backups for Compress and Resize independently of mode. Conversion always retains the source. Rollback protection remains enabled.

## Resize contract

Resize presets are always **target width**, never longest edge.

Required behavior:

- preserve aspect ratio
- derive height automatically
- no crop
- no padding
- no stretching
- no format conversion
- no upscaling
- use high-quality Lanczos3 resampling
- run PNG/JPEG resize output through its native optimizer; optimize WebP/GIF/AVIF in the Sharp resize encoding itself
- never increase file size

If the image is already at or below the requested width, do not enlarge it.

Auto resize keeps lossy WebP sources lossy. JPEG starts at quality 95; known lossy sources can try quality 90, 85, then 80 as needed. Auto and Lossless keep lossless WebP and AVIF on a lossless encoding path, with no lossy fallback to meet the byte budget. In Lossy mode use the selected quality and color limit. Each attempt uses the original image. Keep the original unchanged if no validated resize fits its original byte budget. WebP, GIF and AVIF resize use optimized Sharp encoding directly without a second optimization pass. Normalize embedded color profiles to sRGB in the initial transform; omit profile-preservation retries.

Animated GIF resize is supported while preserving frame count, timing, and loop behavior. Reject APNG, animated WebP, and AVIF sequence/multi-image input for all operations.

## Conversion contract

Static PNG, JPEG, WebP, GIF and AVIF can convert to any other supported static format. Preserve displayed dimensions and the source file, use the destination extension (`.jpg` for JPEG), and number collisions (`image-2.webp`, etc.). Conversion can increase file size. Reject animated and multi-image inputs, including APNG, rather than flattening frames. Same-format conversion is unavailable.

Use the shared Sharp transform and encoding path, followed by OxiPNG or MozJPEG for PNG/JPEG output. Auto converts known lossy sources at quality 85 for JPEG, WebP and AVIF. Lossy WebP uses effort 4 for interactive speed. Otherwise WebP and AVIF use lossless encoding; JPEG uses quality 95; GIF quantizes to a 256-color palette with binary transparency. Lossy mode uses the configured quality and color limit. Preserve alpha in formats that support it. Flatten JPEG transparency to white by default, or black when at least 85% of opacity-weighted visible pixels are near white (RGB channels at least 235, sampled at up to 128px). Ignore hidden RGB. For GIF, use binary alpha; flatten with the same matte rule if every visible pixel would otherwise become transparent.

## Metadata policy

Metadata is secondary to a simple and reliable image pipeline.

For **Resize**, **Convert to**, and lossy recompression:

- let Sharp apply EXIF orientation to pixels via `autoOrient()` and use its reported oriented dimensions
- strip EXIF and IPTC rather than maintaining complex metadata rewrite logic
- normalize embedded ICC profiles to sRGB through Sharp during the initial transform; preserve XMP where practical
- do not reject a resize solely because ICC or XMP metadata changed

Do not add custom EXIF parsing, normalization, offset repair, thumbnail handling, or metadata reconstruction.

For exact lossless compression, retain the existing orientation and straightforward metadata preservation. Validate orientation separately; omit EXIF blob comparison. Do not expand this into a general-purpose metadata system.

If metadata support becomes complicated, prefer stripping or narrowing the guarantee rather than adding bespoke complexity.

## Validation philosophy

Validation should protect the user from meaningful breakage without becoming a second image-processing implementation.

Use two validation levels:

- Lossless compression requires matching decoded pixels/frames, animation controls and checked metadata. Native PNG/JPEG optimization after a transform compares the encoded intermediate with the smaller optimized candidate using this same exact validation. AVIF uses ordinary 8-bit decoded visible-image equivalence even for high-bit source files.
- Resize, conversion and lossy recompression use successful Sharp encoding followed by structural checks of format, displayed dimensions, frame count, timing/loop where relevant, and alpha semantics. Avoid redundant full decoded pixel hashes for these transformations. Reject APNG using lightweight PNG chunk inspection, including single-frame APNG, without inflating its pixels. Use Sharp for all decoded-pixel validation. Preserve orientation and ICC checks for lossless candidates; omit DPI, EXIF, IPTC and XMP comparisons.

Read metadata once per inspected image and reuse it for encoding and validation. Compute exact snapshots only when a smaller lossless candidate needs comparison. Keep all format-specific Sharp encoding options in the shared encoder and source-aware policy in one encoding plan.

Do not require container-level alpha-channel presence when decoded RGBA pixels are identical. Removing an unused fully opaque alpha channel is a valid optimization.

Do not assume every ancillary chunk, internal codec representation, or hidden precision detail must remain identical.

If a stronger guarantee requires significant custom machinery, first ask whether the difference is visible or materially useful. Prefer the simpler contract when it is not.

## Adding a format

Before adding a new format, answer these questions:

1. Can we decode and encode it reliably on all intended platforms?
2. Can we preserve the same file format after Compress and Resize?
3. Is there a maintained optimizer or encoder we can use without a large dependency burden?
4. Can we detect obviously unsafe cases such as animation/multi-image input with simple APIs?
5. Can we validate the visible result without implementing a custom parser?
6. Does the format justify any new native binaries, licenses, or packaging complexity?

Prefer rejecting unusual variants over creating complicated support paths.

## Development

Node.js 22+ is expected for the current tooling.

Keep extension runtime types aligned with the Node 20 bundle target and the minimum supported VS Code API version (1.96). Upgrade tooling and runtime dependencies independently of that compatibility floor. The scoped VSCE minimatch override addresses development-time security advisories until VSCE adopts the fixed dependency upstream.

Common checks:

```sh
npm ci
npm run check
npm run audit:runtime
npm run package:vsix
```

`npm run check` covers TypeScript, tests, formatting, build, and bundle activation checks. `npm run package:vsix` packages and audits the current platform VSIX.

Do not run expensive full release gates for tiny documentation-only changes. Run the smallest validation appropriate to the change.

### Test fixtures

Use both synthetic unit fixtures and fixed real-world regression fixtures.

Synthetic images are appropriate for narrow edge conditions that are easiest to construct explicitly. Product-level behavior should also be exercised against checked-in files under `test/fixtures/`, especially files produced by real software or files that previously exposed a bug.

When a real image exposes a regression, prefer adding a fixed fixture when privacy/licensing permit it. Record its provenance and reason in `test/fixtures/README.md`. Tests must copy fixtures to a temporary directory before exercising in-place compression or resize.

Do not rely only on images generated at test runtime. Encoders often normalize away exactly the strange metadata/container details that regression fixtures are meant to preserve.

Include real photographic conversion regressions, especially JPEG to WebP. Test the actual output codec, encoding options, number of encoding attempts, source preservation, dimensions and practical output-size ratios. Use deterministic encoding checks in CI and record wall-clock performance in local benchmarks. Keep private user images outside the repository.

### Compression benchmark fixtures

Keep compression-performance tuning separate from regression testing. `benchmark/fixtures/` is a deliberately small corpus of realistic, redistributable images used to compare encoder runtime against output size. `test/fixtures/` remains the regression corpus for correctness and odd container/metadata behavior.

Run `npm run benchmark:compression` for the benchmark corpus. Use `--runs 3` when making performance decisions and `--corpus regression` only when a regression fixture is useful for a focused comparison. Benchmark candidates must still run through the normal compression snapshot validation; a smaller candidate that fails validation is evidence against that strategy, not a usable result.

Keep the benchmark corpus under 10 image files. Record source, license/provenance, and any deterministic derivation steps in `benchmark/fixtures/README.md`. Benchmark fixtures must remain excluded from the packaged VSIX.

## Native tools and packaging

The extension ships platform-specific native optimizers. Keep acquisition/versioning reproducible and keep required third-party notices/licenses in the VSIX.

Currently intended release platforms:

- macOS arm64
- macOS x64
- Linux arm64 glibc
- Linux x64 glibc
- Windows x64

Do not casually add a new native dependency. A small compression improvement is usually not worth substantially increasing packaging, licensing, or cross-platform complexity.

## Release boundary

Preparing, testing, and packaging a release is allowed.

Use the workspace `oss-release` tool for release preflight/dry-run and, after explicit approval, the real multi-registry release. Keep `.oss-release.yaml` and the generated trusted-publishing workflow aligned with the project artifact workflow so all registries receive the exact tested VSIX files rather than independent rebuilds.

Do **not** publish to Visual Studio Marketplace/Open VSX, create or push release tags, push a public repository, or otherwise make a public release without explicit user approval immediately before that action.

## Keep documentation aligned

When product behavior changes, update the relevant documentation in the same change:

- `AGENTS.md` for durable engineering/product principles
- `README.md` for user-facing behavior and guarantees
- `CHANGELOG.md` for release-visible changes
- `buildplan.md` for current implementation state and remaining release work

Prefer one clear source of truth over duplicating detailed implementation explanations across many files.
