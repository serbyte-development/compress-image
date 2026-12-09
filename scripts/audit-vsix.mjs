import { readFile } from "node:fs/promises";
import path from "node:path";
import yauzl from "yauzl";

const [vsixArgument, expectedTarget] = process.argv.slice(2);
if (!vsixArgument || !expectedTarget) {
  throw new Error("Usage: node scripts/audit-vsix.mjs <vsix-path> <target>");
}

const vsixPath = path.resolve(vsixArgument);
const archive = await new Promise((resolve, reject) => {
  yauzl.open(vsixPath, { lazyEntries: true }, (error, zipfile) => {
    if (error) reject(error);
    else resolve(zipfile);
  });
});

const entries = new Set();
const captured = new Map();
const captureNames = new Set([
  "extension.vsixmanifest",
  "extension/package.json",
]);

await new Promise((resolve, reject) => {
  archive.on("error", reject);
  archive.on("end", resolve);
  archive.on("entry", (entry) => {
    entries.add(entry.fileName);
    if (!captureNames.has(entry.fileName)) {
      archive.readEntry();
      return;
    }

    archive.openReadStream(entry, (error, stream) => {
      if (error) {
        reject(error);
        return;
      }
      const chunks = [];
      stream.on("data", (chunk) => chunks.push(chunk));
      stream.on("error", reject);
      stream.on("end", () => {
        captured.set(entry.fileName, Buffer.concat(chunks));
        archive.readEntry();
      });
    });
  });
  archive.readEntry();
});

const executableSuffix = expectedTarget.startsWith("win32-") ? ".exe" : "";
const required = [
  "extension/LICENSE.txt",
  "extension/SUPPORT.md",
  "extension/THIRD_PARTY_NOTICES.md",
  "extension/changelog.md",
  "extension/dist/extension.js",
  "extension/images/compress-image-menu-item.png",
  "extension/images/compress-image-snackbar-item.png",
  "extension/images/icon.png",
  "extension/package.json",
  "extension/readme.md",
  `extension/vendor/oxipng/oxipng${executableSuffix}`,
  "extension/vendor/oxipng/LICENSE",
  `extension/vendor/mozjpeg/jpegtran${executableSuffix}`,
  "extension/vendor/mozjpeg/LICENSE.md",
  "extension/vendor/licenses/sharp-LICENSE",
];

for (const requiredPath of required) {
  if (!entries.has(requiredPath)) {
    throw new Error(`VSIX is missing required file: ${requiredPath}`);
  }
}

const forbidden = [
  /^extension\/(?:\.env|\.secrets\/|\.git\/)/,
  /^extension\/\.oss-release\.ya?ml$/,
  /^extension\/(?:buildplan\.md|PUBLISHING\.md|tsconfig\.json|package-lock\.json|\.DS_Store)$/,
  /^extension\/(?:benchmark|src|test|scripts)\//,
  /^extension\/node_modules\/@343dev\//,
  /^extension\/node_modules\/@upng\//,
  /^extension\/vendor\/licenses\/upng-LICENSE$/,
  /^extension\/vendor\/(?:gifsicle|libwebp)\//,
];

for (const entry of entries) {
  if (forbidden.some((pattern) => pattern.test(entry))) {
    throw new Error(`VSIX contains forbidden release file: ${entry}`);
  }
}

const manifest = captured.get("extension.vsixmanifest")?.toString("utf8") ?? "";
if (!manifest.includes(`TargetPlatform="${expectedTarget}"`)) {
  throw new Error(`VSIX target mismatch: expected ${expectedTarget}`);
}

const manifestPackage = JSON.parse(
  captured.get("extension/package.json").toString("utf8"),
);
const sourcePackage = JSON.parse(
  await readFile(path.resolve("package.json"), "utf8"),
);
for (const key of ["name", "version", "publisher"]) {
  if (manifestPackage[key] !== sourcePackage[key]) {
    throw new Error(`VSIX package ${key} does not match source package.json`);
  }
}

const explorerMenu = manifestPackage.contributes?.menus?.["explorer/context"];
const expectedWhen =
  "resourceScheme == file && !explorerResourceIsFolder && resourceExtname =~ /\\.(png|jpe?g|webp|gif|avif)$/i";
if (
  !Array.isArray(explorerMenu) ||
  explorerMenu.length !== 1 ||
  explorerMenu[0]?.submenu !== "compressImage.menu" ||
  explorerMenu[0]?.when !== expectedWhen
) {
  throw new Error("VSIX Explorer context-menu format scope is unexpected");
}

const submenus = manifestPackage.contributes?.submenus ?? [];
const submenuLabels = new Map(
  submenus.map((submenu) => [submenu.id, submenu.label]),
);
if (
  submenuLabels.get("compressImage.menu") !== "Compress Image" ||
  submenuLabels.get("compressImage.resizeMenu") !== "Resize" ||
  submenuLabels.get("compressImage.convertMenu") !== "Convert to" ||
  submenuLabels.size !== 3
) {
  throw new Error("VSIX Compress Image submenu contributions are unexpected");
}

const rootMenu = manifestPackage.contributes?.menus?.["compressImage.menu"];
const expectedRoot = [
  { command: "compressImage.compressImage", group: "1_compress" },
  { submenu: "compressImage.resizeMenu", group: "2_resize" },
  { submenu: "compressImage.convertMenu", group: "3_convert" },
];
if (JSON.stringify(rootMenu) !== JSON.stringify(expectedRoot)) {
  throw new Error("VSIX Compress Image submenu contents are unexpected");
}

const expectedResizeCommands = [
  "compressImage.resize256",
  "compressImage.resize512",
  "compressImage.resize1080",
];
if (
  JSON.stringify(
    manifestPackage.contributes.menus["compressImage.resizeMenu"]?.map(
      (item) => item.command,
    ),
  ) !== JSON.stringify(expectedResizeCommands)
) {
  throw new Error("VSIX Resize submenu contents are unexpected");
}

const expectedConvertCommands = ["PNG", "JPEG", "WEBP", "GIF", "AVIF"].map(
  (format) => `compressImage.convert${format}`,
);
if (
  JSON.stringify(
    manifestPackage.contributes.menus["compressImage.convertMenu"]?.map(
      (item) => item.command,
    ),
  ) !== JSON.stringify(expectedConvertCommands)
) {
  throw new Error("VSIX Convert to submenu contents are unexpected");
}

const sharpTarget = expectedTarget.replace("win32-", "win32-");
if (
  ![...entries].some((entry) => entry.includes(`/@img/sharp-${sharpTarget}/`))
) {
  throw new Error(
    `VSIX does not contain Sharp native package for ${expectedTarget}`,
  );
}

console.log(
  `VSIX audit passed: ${path.basename(vsixPath)} (${entries.size} files, ${expectedTarget})`,
);
