#!/usr/bin/env node
/**
 * Runs one project command with every temporary file and cache this checkout generates kept inside the checkout (`.tmp/`), so a test run
 * or a build never writes into the user's `%TEMP%` or the shared npm cache.
 *
 * Process-scoped on purpose: the variables are set for the child only. The parent shell, other projects and other software keep their own
 * environment, and nothing global (user environment, machine environment, user `.npmrc`) is changed.
 *
 *   node scripts/dev/local-temp.mjs npm run typecheck --workspaces
 *   node scripts/dev/local-temp.mjs --shell "tsx --test test/x.test.ts"
 */
import { existsSync, mkdirSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const run = join(root, '.tmp', 'run');
const npmCache = join(root, '.tmp', 'npm-cache');
mkdirSync(run, { recursive: true });
mkdirSync(npmCache, { recursive: true });

const argv = process.argv.slice(2);
const shell = argv[0] === '--shell';
let command = shell ? argv.slice(1).join(' ') : argv[0];
const args = shell ? [] : argv.slice(1);
if (!command) { console.error('usage: local-temp.mjs [--shell] <command> [args...]'); process.exit(2); }

// npm.cmd needs a shell on Windows. Invoke its actual CLI so spaced arguments survive unchanged.
if (!shell && command === 'node') command = process.execPath;
if (!shell && command === 'npm' && (process.env.npm_execpath || process.platform === 'win32')) {
  const cli = process.env.npm_execpath || (process.env.PATH ?? '').split(delimiter)
    .map(dir => join(dir, 'node_modules', 'npm', 'bin', 'npm-cli.js')).find(existsSync);
  if (!cli) throw new Error('Cannot locate the npm CLI on PATH.');
  command = process.execPath;
  args.unshift(cli);
}
const child = spawn(command, args, {
  stdio: 'inherit', cwd: process.cwd(), shell,
  env: { ...process.env, TMPDIR: run, TEMP: run, TMP: run, npm_config_cache: npmCache, npm_config_tmp: run },
});
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => { try { child.kill(signal); } catch { /* already gone */ } });
child.on('error', (error) => { console.error(`local-temp: ${String(error)}`); process.exit(1); });
child.on('exit', (code, signal) => process.exit(code ?? (signal ? 1 : 0)));
