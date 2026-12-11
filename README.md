# Compress Image

[![CI](https://github.com/Serbyte-Development/compress-image/actions/workflows/ci.yml/badge.svg)](https://github.com/Serbyte-Development/compress-image/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow)](LICENSE)

[![Visual Studio Marketplace Version](https://img.shields.io/visual-studio-marketplace/v/serbytedevelopment.compress-images)](https://marketplace.visualstudio.com/items?itemName=serbytedevelopment.compress-images)
[![Visual Studio Marketplace Installs](https://img.shields.io/visual-studio-marketplace/i/serbytedevelopment.compress-images)](https://marketplace.visualstudio.com/items?itemName=serbytedevelopment.compress-images)
[![Open VSX Version](https://img.shields.io/open-vsx/v/serbytedevelopment/compress-images)](https://open-vsx.org/extension/serbytedevelopment/compress-images)

Compress, resize and convert images directly from the VS Code Explorer.

## How it works

Right-click an image in the VS Code Explorer and open **Compress Image**.

- **Compress** optimizes the image in place.
- **Resize** offers 256px, 512px and 1080px widths.
- **Convert to** offers PNG, JPEG, WebP, GIF and AVIF, excluding the source format.

Resize keeps the original aspect ratio, never crops or stretches the image, and never makes a small image larger. Images are optimized automatically as part of resizing.

Resize never increases file size. JPEG, WebP, and AVIF may use high-quality lossy encoding to fit within the original file size. If the requested resize would still produce a larger file, the original is left unchanged.

Resize preserves compatible color profiles where possible and converts incompatible profiles to sRGB. Metadata changes alone do not block resizing.

Compression only replaces the original when the result is smaller and passes validation. If it cannot make the image smaller safely, the original is left alone.

By default, when compression or resizing succeeds, an exact copy of the original is saved beside the optimized file as `filename-original.ext`. Existing backups are preserved using numbered names such as `filename-original-2.ext`. Unchanged images do not produce backups.

Conversion saves a new file beside the untouched source, keeping its displayed dimensions. Existing files are preserved using numbered names, such as `photo-2.webp`. Conversion may increase file size depending on the target format. PNG, WebP and AVIF retain transparency. JPEG uses a white background, or black for predominantly white images. GIF uses a limited color palette and binary transparency; a faint image that would disappear is flattened instead. Animated and multi-image conversion is unsupported.

Everything runs locally. Your images never leave your machine.

## Settings

Open **Settings → Extensions → Compress Image**, or search for `@ext:serbytedevelopment.compress-images`. Preferences can be set globally or per workspace.

| Setting           | Default       | Behavior                                                                                                                                      |
| ----------------- | ------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| Compression Mode  | Lossy         | Choose Auto, Lossless or Lossy.                                                                                                               |
| Quality           | 90            | JPEG, WebP and AVIF encoding quality (1–100).                                                                                                 |
| Max Colors        | 0 (unlimited) | PNG and GIF palette limit (2–256, including transparency). The encoder may use fewer colors. GIF always has a maximum of 256 palette entries. |
| Preserve Original | On            | Keep the original sibling after Compress or Resize. Conversion always preserves its source.                                                   |

By default, Lossy mode uses quality 90 for JPEG, WebP and AVIF. PNG and GIF compression preserve decoded pixels unless a palette limit is configured. Auto uses high-quality lossy encoding for already-lossy JPEG and WebP sources when converting or resizing, and when recompressing lossy WebP. In Auto mode, JPEG compression uses coefficient-level optimization, and lossless sources retain their decoded quality where supported. AVIF losslessness cannot be reliably detected, so Auto conservatively preserves its quality.

Quality and Max Colors only apply in Lossy mode. Explicit Lossless preserves quality wherever the format permits, subject to the inherent encoding limitations of JPEG/GIF and resizing. Compress and Resize retain the file-size safeguard in all modes. Lossy re-encoding may reduce quality further each time it is applied.

![Compress Image result notification](images/compress-image-snackbar-item.png)

## Supported formats

| Format     | Compress      | Resize                   | Convert       |
| ---------- | ------------- | ------------------------ | ------------- |
| PNG        | Yes           | Yes                      | Yes           |
| JPEG / JPG | Yes           | Yes                      | Yes           |
| WebP       | Static images | Static images            | Static images |
| GIF        | Yes           | Yes, including animation | Static images |
| AVIF       | Static images | Static images            | Static images |

Animated PNG (APNG), animated WebP, AVIF image sequences, and multi-image AVIF files are unsupported and left unchanged. HEIC, TIFF, BMP, SVG, and other formats are also currently unsupported.

## Platforms

Compress Image supports macOS on Apple Silicon and Intel, Linux on arm64 and x64 using glibc, and Windows on x64. VS Code 1.96.0 or newer is required.

Remote SSH, WSL, and dev containers work when the matching platform version of the extension is installed in the remote environment.

## Support

Found a bug or an image that does not behave as expected? Open an issue in the GitHub repository. See [SUPPORT.md](SUPPORT.md) for details that can help reproduce image problems.

## License

Compress Image is MIT licensed. Bundled image tools and libraries retain their own licenses; see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

**Developed and maintained by [Serbyte Development](https://www.serbyte.net/).**
