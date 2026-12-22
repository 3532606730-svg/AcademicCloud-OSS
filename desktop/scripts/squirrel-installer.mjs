import installer from "electron-winstaller";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const desktop = fileURLToPath(new URL("../", import.meta.url));
const config = JSON.parse(await readFile(join(desktop, "package.json"), "utf8"));
const [appDirectory, outputDirectory, vendor] = process.argv.slice(2);
const signWithParams = process.env.AC_WINDOWS_SIGN_PARAMS?.trim() || undefined;
await installer.createWindowsInstaller({
  appDirectory, outputDirectory, vendorDirectory: vendor, name: "AcademicCloud", exe: "AcademicCloud.exe",
  authors: config.author, title: config.productName, description: config.description,
  setupIcon: join(desktop, "src", "academiccloud.ico"),
  // The default nuspec only includes Electron's LICENSE at the application root.
  additionalFiles: ["LICENSES.chromium.html", "version"].map(src => ({ src, target: "lib\\net45\\" + src })),
  setupExe: "AcademicCloud-Setup.exe", noMsi: true, noDelta: true,
  ...(signWithParams ? { signWithParams } : {}),
});
