import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));
const contracts = "@academiccloud/compute-contracts";
const backend = "@academiccloud/backend";
const frontend = "@academiccloud/frontend";
const compute = "@academiccloud/compute";

function workspace(script, ...names) {
  return ["npm", "run", script, ...names.flatMap(name => ["--workspace", name])];
}

export function workspaceChecks(mode) {
  const build = [workspace("build", contracts, backend, compute), workspace("build:app", frontend)];
  if (mode === "build") return build;
  if (!["ci", "ci-tests", "all-tests"].includes(mode)) throw new Error("Expected build, ci, ci-tests or all-tests");
  const checks = [];
  if (mode === "ci") {
    // Frontend's build checks both application and tooling types. The other workspaces include tests in typecheck.
    checks.push(workspace("typecheck", contracts, backend, compute), ...build);
  } else {
    checks.push(workspace("build", contracts));
  }
  checks.push(workspace("test", contracts), workspace("test:inner", backend, frontend));
  if (mode === "all-tests") {
    checks.push(workspace("test:inner", compute), ["node", "--test", "scripts/oss-cors-contract.test.mjs"]);
  } else {
    checks.push(["node", "scripts/test-compute-unit.mjs"], ["npm", "run", "test:ops"]);
  }
  if (mode === "ci") checks.push(["node", "backend/scripts/compiled-acceptance.mjs"]);
  return checks;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  for (const [program, ...args] of workspaceChecks(process.argv[2])) {
    if (program === "npm" && !process.env.npm_execpath) throw new Error("Run the workspace checks through npm.");
    const argv = program === "npm" ? [process.env.npm_execpath, ...args] : args;
    const result = spawnSync(process.execPath, argv, { cwd: root, stdio: "inherit" });
    if (result.error) throw result.error;
    if (result.status !== 0) { process.exitCode = result.status ?? 1; break; }
  }
}
