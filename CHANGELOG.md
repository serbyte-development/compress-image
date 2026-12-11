# Changelog

## Unreleased

- Default to Lossy compression at quality 90. Auto and Lossless remain available. Original backups and file-size safeguards remain enabled.

## 0.3.0

- Preserve 16-bit PNG precision during lossless compression and resizing, handle high-bit-depth alpha correctly when converting to GIF, and verify CMYK JPEG color conversion. Hide image commands on Explorer folders.
- Removed APNG support and the UPNG dependency. Static PNG validation now uses Sharp; animated PNG content is rejected before encoding, including files with a `.png` extension.
- Simplified transforms to normalize embedded color profiles to sRGB in the initial encode. Removed DPI, IPTC and XMP comparisons from lossless candidate validation.
- Use Sharp's oriented dimensions directly and remove EXIF blob comparison. Transforms continue to normalize orientation and strip EXIF.
- Consolidated source-aware encoding decisions and Sharp encoding paths. Resize, conversion and lossy recompression use structural validation without redundant full-image hashes; exact pixel and checked-metadata validation remains required for lossless optimization.
- Default to source-aware Auto compression mode. Already-lossy JPEG and WebP sources use high-quality lossy conversion to WebP/AVIF instead of expensive lossless re-encoding. Lossless sources retain lossless encoding where supported.
- Use effort 4 for lossy WebP encoding. Retain coefficient-level JPEG compression in Auto, and preserve explicit Lossless and Lossy overrides.
- Add real photographic regression tests for output encoding, conversion size, encoder effort, number of attempts and source preservation. Auto and Lossless no longer silently switch lossless WebP/AVIF resizing to lossy encoding to fit the byte budget.

## 0.2.0

- Added format conversion between static PNG, JPEG, WebP, GIF and AVIF, with collision-safe sibling files and automatic transparency handling.
- Added native settings for compression mode, quality, max colors and original preservation. Lossless remains the default; lossy settings apply to compression, resizing and conversion.
- Compress and Resize now preserve exact original copies by default, with optional backup removal and rollback protection.
- Resize now enforces the original file-size budget and uses compatible color profiles or color-managed sRGB conversion. WebP, GIF and AVIF resize and optimize in one Sharp encoding per attempt.
- Simplified the Explorer menu into Compress, Resize and Convert to, backed by one shared processing pipeline.
- Updated Sharp to 0.35.6 with native-library security fixes, OxiPNG to 10.2.1 and compatible development tooling.

## 0.1.0

- Initial release of Compress Image.
- Explorer submenu with best-effort lossless compression plus width-only 256 px, 512 px, and 1080 px resize actions for static PNG, JPEG, static WebP, GIF, and normal static 8/10/12-bit AVIF. APNG and animated WebP resize reject safely rather than flattening animation; AVIF sequences/multi-image AVIF reject for both actions.
- Resize preserves aspect ratio and source format, never crops/pads/stretches/upscales, uses high-quality Lanczos3 resampling, normalizes visible orientation into static-image pixels, intentionally strips EXIF/IPTC metadata, then runs the existing format-specific optimizer before atomic replacement.
- PNG optimization with OxiPNG `-o 1`, including validated deinterlacing; replacement requires identical decoded pixels/frames and checked fields.
- Coefficient-level JPEG optimization with MozJPEG `jpegtran` progressive `-fastcrush` for a much better time/size tradeoff without image-sample re-encoding.
- Static WebP recompression with Sharp lossless effort 6 and exact transparent RGB preservation; replacement requires identical decoded RGBA pixels and checked fields.
- GIF optimization with Sharp effort 7; replacement requires identical decoded frames, timing/loop behavior, and checked fields.
- Normal static 8/10/12-bit AVIF recompression with Sharp lossless mode at effort 4; source bit depth is requested when straightforward, while validation intentionally uses 8-bit decoded visible-image equivalence so exact high-bit sample precision may normalize. AVIF sequence/multi-image containers remain rejected safely.
- Output validation before replacement, including decoded pixels/frames, dimensions, selected exposed metadata fields, orientation/density, animation timing, loop behavior, and APNG frame controls where applicable.
- Originals are replaced only when a validated result is smaller.
- Platform-specific packages for macOS arm64/x64, Linux arm64/x64, and Windows x64.
