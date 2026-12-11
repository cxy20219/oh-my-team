import { execFileSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, parse, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const INSTALL_MARKER = ".oh-my-team-plugin.json";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const plugin = join(repo, "packages", "opencode");
const core = join(repo, "packages", "core");
const defaultDest = join(homedir(), ".config", "opencode", "oh-my-team-plugin");

function refuse(dest, reason) {
  throw new Error(`refusing to install into ${dest}: ${reason}`);
}

export function validateDestination(dest) {
  const target = resolve(dest);
  const home = resolve(homedir());
  if (target === parse(target).root) refuse(target, "filesystem root");
  if (target === home) refuse(target, "home directory");
  if (target === repo) refuse(target, "repository root");
  if (repo.startsWith(`${target}${sep}`)) refuse(target, "ancestor of the repository");
  if (existsSync(target)) {
    const info = lstatSync(target);
    if (info.isSymbolicLink()) refuse(target, "existing path is a symbolic link");
    if (!info.isDirectory()) refuse(target, "existing path is not a directory");
    if (!existsSync(join(target, INSTALL_MARKER))) {
      refuse(
        target,
        `existing directory is not an oh-my-team install (missing ${INSTALL_MARKER}); remove it manually if it is safe`,
      );
    }
  }
  return target;
}

function assertPresent(path, label) {
  if (!existsSync(path)) {
    throw new Error(`install verification failed: missing ${label} (${path})`);
  }
}

function stage(dest) {
  const staging = `${dest}.tmp-${process.pid}`;
  rmSync(staging, { recursive: true, force: true });
  mkdirSync(join(staging, "node_modules", "@oh-my-team", "core"), { recursive: true });
  mkdirSync(join(staging, "node_modules", "@opencode"), { recursive: true });

  cpSync(join(plugin, "dist"), join(staging, "dist"), { recursive: true });
  cpSync(join(plugin, "package.json"), join(staging, "package.json"));
  cpSync(join(core, "dist"), join(staging, "node_modules", "@oh-my-team", "core", "dist"), {
    recursive: true,
  });
  cpSync(
    join(core, "package.json"),
    join(staging, "node_modules", "@oh-my-team", "core", "package.json"),
  );

  const pluginDep = join(plugin, "node_modules", "@opencode", "plugin");
  if (!existsSync(pluginDep)) {
    throw new Error(`missing ${pluginDep}; run pnpm install first`);
  }
  symlinkSync(pluginDep, join(staging, "node_modules", "@opencode", "plugin"), "dir");

  writeFileSync(
    join(staging, INSTALL_MARKER),
    `${JSON.stringify({ installer: "oh-my-team", version: 1 }, null, 2)}\n`,
    "utf8",
  );

  assertPresent(join(staging, "dist", "index.js"), "plugin dist/index.js");
  assertPresent(join(staging, "package.json"), "plugin package.json");
  assertPresent(
    join(staging, "node_modules", "@oh-my-team", "core", "dist", "index.js"),
    "core dist/index.js",
  );
  assertPresent(
    join(staging, "node_modules", "@oh-my-team", "core", "package.json"),
    "core package.json",
  );
  assertPresent(join(staging, "node_modules", "@opencode", "plugin"), "@opencode/plugin link");
  return staging;
}

function swap(staging, dest) {
  const backup = `${dest}.bak-${Date.now()}`;
  const hasPrevious = existsSync(dest);
  if (hasPrevious) renameSync(dest, backup);
  try {
    renameSync(staging, dest);
  } catch (error) {
    if (hasPrevious && !existsSync(dest)) {
      try {
        renameSync(backup, dest);
      } catch {
        // Leave the backup for manual recovery rather than deleting it.
      }
    }
    throw error;
  }
  if (hasPrevious) rmSync(backup, { recursive: true, force: true });
}

export function install(options = {}) {
  const dest = validateDestination(options.dest ?? defaultDest);
  if (options.build !== false && !process.argv.includes("--no-build")) {
    execFileSync("pnpm", ["build"], { cwd: repo, stdio: "inherit" });
  }
  mkdirSync(dirname(dest), { recursive: true });
  let staging = `${dest}.tmp-${process.pid}`;
  try {
    staging = stage(dest);
    swap(staging, dest);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
  return dest;
}

function main() {
  try {
    const dest = install({
      dest: process.env.OH_MY_TEAM_PLUGIN_DIR
        ? resolve(process.env.OH_MY_TEAM_PLUGIN_DIR)
        : defaultDest,
    });
    const legacy = join(homedir(), ".config", "opencode", "plugins", "oh-my-team");
    if (existsSync(legacy)) {
      console.warn(
        `warning: remove ${legacy}; OpenCode auto-loads it as a second plugin and a ` +
          "rebuilding checkout makes every request fail to activate plugins.",
      );
    }
    console.log(`installed: ${dest}`);
    console.log("global config entry:");
    console.log(`  "plugins": ["file://${dest}"]`);
    console.log("then run: opencode reload");
  } catch (error) {
    console.error(`[oh-my-team] install failed: ${error instanceof Error ? error.message : error}`);
    process.exitCode = 1;
  }
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    return (
      realpathSync(resolve(process.argv[1])) ===
      realpathSync(fileURLToPath(import.meta.url))
    );
  } catch {
    return false;
  }
}

if (isMainModule()) main();
