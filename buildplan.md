# Compress Image — Build Plan

Build a small VS Code extension that lets a developer right-click an image in the Explorer to compress or resize it in place, or convert it to a sibling file in another supported format, with no required configuration.

This is a living build plan, not a rigid implementation spec. Use the best solution discovered while building, keep the product simple, and update the plan when real implementation or testing reveals a better direction.

## Product rules

- Compress and Resize keep the original file format. Compression keeps dimensions unchanged; resize changes width only and derives height from the original aspect ratio. Convert to explicitly creates a new file in the selected format.
- Default to Lossy compression at quality 90, with simple format-specific validation strong enough for predictable in-place replacement without bespoke complexity. Keep explicit Auto and Lossless modes.
- Lossless compression requires matching decoded pixels/frames under the format-specific validation contract plus the animation controls and exposed metadata fields the validator explicitly compares. AVIF intentionally validates the 8-bit decoded visible image rather than exact high-bit sample precision. Opt-in lossy compression uses transform validation.
- Compression never replaces the original unless the result is smaller and valid. Resize also requires a validated result no larger than the original file, with bounded quality fallbacks for JPEG, WebP, and AVIF.
- Compress and Resize share a byte-for-byte sibling backup and rollback mechanism before replacement, using `-original` and numbered suffixes for collisions. Preserve Original controls whether the backup remains after success.
- Native settings expose Compression Mode, Quality, Max Colors and Preserve Original. Lossy at quality 90 is the default. See `AGENTS.md` for the source-aware settings contract.
- All commands use the same `processImage` pipeline and source-aware encoding plan. A target width enables resize and quality fallbacks; a target format enables conversion. A single Sharp encoder uses inspected metadata. Structural validation handles transforms, while exact snapshots are computed on demand for smaller lossless optimization candidates (including native PNG/JPEG optimization of a transformed intermediate). Temporary file cleanup and collision-safe copying remain shared.
- Conversion retains the original file and displayed dimensions, allows larger output when necessary, and rejects animation loss. See the conversion contract in `AGENTS.md`.
- Resize never crops, pads, stretches, converts formats, or upscales.
- PNG/JPEG run the native optimizer after resizing. WebP/GIF/AVIF use a single optimized Sharp encoding per resize attempt, skipping the redundant second optimization pass.
- Keep the Explorer UX to one **Compress Image** menu containing **Compress**, **Resize** (256/512/1080 px), and **Convert to** (PNG/JPEG/WebP/GIF/AVIF).
- Support as many common image formats as can be handled strongly and reliably without bloating the extension.

## Build checklist

- [x] Establish the minimal VS Code extension structure and a fast local development/test loop.
- [x] Implement the Explorer right-click **Compress Image** workflow for supported image files.
- [x] Add **Compress Image ▸ Resize ▸ 256 / 512 / 1080 px** using width-only high-quality resampling, no upscaling, and post-resize optimization.
- [x] Add **Compress Image ▸ Convert to** for static supported formats, including transparency handling, source preservation and collision-safe sibling output.
- [x] Build the compression layer around the strongest practical optimizer(s) for each supported format, allowing the exact tool choices and strategy to evolve from testing.
- [x] Make compression safe: validate decoded output and explicitly checked format fields, avoid destructive writes, and keep the original whenever optimization does not produce a real win.
- [x] Give concise success, no-op, unsupported-format, and failure feedback inside VS Code.
- [x] Test representative real-world images across the supported formats, including already-optimized files and edge cases such as transparency, metadata/orientation, and animation where applicable.
- [x] Add automated coverage for the important product guarantees and compression behavior.
- [ ] Verify the extension works cleanly across every practical VS Code platform we intend to support and that any bundled/native tooling is handled reliably. macOS arm64, macOS x64, and Linux arm64 are verified locally; Linux x64 and Windows x64 are wired into CI and must pass there before publishing.
- [x] Keep the codebase and dependency surface as small and understandable as possible while preserving compression quality.
- [x] Prepare the project for a separate publishing-readiness pass, but do not publish anything without Austin's manual review and approval.

## Current implementation notes

- Supported formats: static PNG, JPEG, static WebP, GIF, and normal static 8/10/12-bit AVIF. APNG, animated WebP, and AVIF image-sequence/multi-image containers are rejected before processing. HEIC is intentionally unsupported.
- Explorer UX includes `Compress Image ▸ Compress`, `Compress Image ▸ Resize ▸ 256 px / 512 px / 1080 px`, and `Compress Image ▸ Convert to` for supported static formats. Resize targets rendered width, preserves aspect ratio, never upscales, and retains the source format. The menu excludes folders and explicit `.apng` filenames.
- Resize uses Sharp Lanczos3 resampling with `fastShrinkOnLoad: false`. Sharp applies orientation, strips EXIF/IPTC, and normalizes embedded profiles to sRGB in the initial encode. APNG and animated WebP are detected from container chunks, including single-frame animation containers. AVIF relies on Sharp decode support and page count. Structural validation checks dimensions, frame count/timing/loop, and alpha. PNG/JPEG then use their native optimizers; WebP/GIF/AVIF are already optimized.
- PNG uses OxiPNG 10.2.1 at `-o 1`. Interlaced inputs also try a deinterlaced candidate. Sharp validates decoded pixels, using `rgb16` and unsigned 16-bit raw samples for high-bit PNG. PNG transforms preserve 16-bit output unless palette quantization is requested. This favors interactive speed over expensive compression-level searches.
- JPEG uses MozJPEG 4.1.5 `jpegtran`, built as a static coefficient-level transcoder from checksum-pinned upstream source during setup. Production uses one progressive `-fastcrush` candidate without decoding/re-encoding image samples. Five-run benchmark medians cut the representative two-image encoder time from about 193.5 ms for full progressive scan optimization to 67.6 ms for `-fastcrush`, with only about 0.48% larger output. The old baseline candidate is no longer generated because it did not reduce either benchmark JPEG. The build disables SIMD to avoid a NASM/Yasm packaging dependency; this changes speed, not JPEG coefficients or compression decisions.
- Static WebP uses Sharp 0.35.6 lossless encoding at effort 6 with `exact: true` for lossless inputs and quality 85/effort 4 for Auto lossy recompression and conversion. The previous 0.35.3 lossless benchmark found it within about 0.7% of the smallest former `cwebp -z 9` output while being roughly 8x faster, so the separate libwebp runtime was removed. The source-aware regression benchmark used a private 5925 × 3334 JPEG (1.55 MB): the former default produced an 8.02 MB lossless WebP; Auto produced 1.35 MB in 1.68 seconds end to end on the local Mac. The source remains private and untouched.
- Normal static 8/10/12-bit AVIF uses Sharp 0.35.6 at effort 4. Preserve the reported AVIF bit depth when possible, with 8-bit visible-image comparison for lossless candidates. Exact high-bit sample precision can normalize during decode/re-encode. Resize follows the common transform policy. Sequence/multi-image AVIF remains rejected.
- GIF uses Sharp 0.35.6 at effort 7 with duplicate-frame preservation. A 30-frame benchmark fixture on 0.35.3 showed Sharp preserved the extension's exact frame/timing contract while Gifsicle collapsed equivalent frames, so the separate Gifsicle runtime was removed.
- Exact lossless optimization compares decoded pixels, orientation, embedded ICC profiles, and GIF frame count/timing/loop. Transforms use Sharp's oriented dimensions and structural validation. Decoded RGBA equality permits removal of unused fully opaque alpha. GIF conversion respects native alpha sample depth when deciding whether faint transparency requires flattening.
- Native tool acquisition is checksum-pinned. OxiPNG binaries are fetched per platform; MozJPEG is compiled with a dev-only cross-platform CMake runtime so local/CI packaging does not depend on a system CMake install. Sharp supplies its normal platform package. Native VSIX packaging is platform-tagged. CI is configured for macOS arm64/x64, Linux arm64/x64, and Windows x64. Windows ARM64 remains intentionally unsupported for v0.1.0.
- Release-readiness metadata and polish are complete locally: MIT license, README, changelog, support policy, third-party notices/source availability, icon, real VS Code result screenshot, marketplace metadata/keywords, workspace/virtual-workspace capability declarations, platform-specific packaging, bundle activation check, runtime dependency audit, and actual VSIX contents audit.
- The darwin-arm64 VSIX has been installed into an isolated VS Code 1.133.0 profile and exercised through the Explorer context menu. An intentionally inefficient 3.09 MB PNG compressed to 5.77 KB, with output validation passing before replacement. The VSIX also installs successfully into an isolated Cursor 3.16.17 profile; Cursor's fresh-profile login/onboarding gate prevented a clean no-account Explorer interaction smoke test.
- Release orchestration is configured through the workspace `oss-release` tool. The project-owned release workflow only builds/uploads the five exact VSIX artifacts; `oss-release` owns tagging, GitHub Release creation, Open VSX publication from those collected files, and Marketplace trusted publishing from the same GitHub Release assets.
- Publishing remains a hard manual gate. No Visual Studio Marketplace/Open VSX publish, public GitHub repo creation/push, release tag, or other public release action may occur until Austin reviews and explicitly approves it.
