// Run after npm ci at the repository root. No argument verifies the checked-in icon.
// An explicit output path creates a new ICO without overwriting existing artwork.
import { readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";

const args = process.argv.slice(2);
if (args.length > 1) throw new Error("Usage: node desktop/scripts/windows-icon.mjs [new-file.ico]");
const require = createRequire(new URL("../../compute/package.json", import.meta.url));
const { createCanvas, loadImage } = require("@napi-rs/canvas");
const svg = await readFile(new URL("../../frontend/public/favicon.svg", import.meta.url));
const master = createCanvas(256, 256);
master.getContext("2d").drawImage(await loadImage(svg), 0, 0, 256, 256);

// ICO directory followed by one PNG per size. Scale the same raster for each entry.
const sizes = [16, 24, 32, 48, 64, 128, 256];
const directory = Buffer.alloc(6 + sizes.length * 16);
directory.writeUInt16LE(1, 2);
directory.writeUInt16LE(sizes.length, 4);
let offset = directory.length;
const frames = sizes.map((size, index) => {
  const canvas = createCanvas(size, size);
  canvas.getContext("2d").drawImage(master, 0, 0, size, size);
  const png = canvas.toBuffer("image/png");
  const entry = 6 + 16 * index;
  directory[entry] = directory[entry + 1] = size === 256 ? 0 : size;
  directory.writeUInt16LE(1, entry + 4);
  directory.writeUInt16LE(32, entry + 6);
  directory.writeUInt32LE(png.length, entry + 8);
  directory.writeUInt32LE(offset, entry + 12);
  offset += png.length;
  return png;
});
const icon = Buffer.concat([directory, ...frames]);
if (args.length) {
  await writeFile(args[0], icon, { flag: "wx" });
} else {
  const existing = await readFile(new URL("../src/academiccloud.ico", import.meta.url));
  if (!icon.equals(existing)) throw new Error("Windows icon differs from the rasterized favicon");
  console.log("Windows icon matches favicon.svg at all seven sizes.");
}
