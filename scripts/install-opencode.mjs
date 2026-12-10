import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, rmSync, symlinkSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const dest = process.env.OH_MY_TEAM_PLUGIN_DIR
  ? resolve(process.env.OH_MY_TEAM_PLUGIN_DIR)
  : join(homedir(), ".config", "opencode", "oh-my-team-plugin");
const plugin = join(repo, "packages", "opencode");
const core = join(repo, "packages", "core");

if (!process.argv.includes("--no-build")) {
  execFileSync("pnpm", ["build"], { cwd: repo, stdio: "inherit" });
}

rmSync(dest, { recursive: true, force: true });
mkdirSync(join(dest, "node_modules", "@oh-my-team", "core"), { recursive: true });
mkdirSync(join(dest, "node_modules", "@opencode"), { recursive: true });

cpSync(join(plugin, "dist"), join(dest, "dist"), { recursive: true });
cpSync(join(plugin, "package.json"), join(dest, "package.json"));
cpSync(join(core, "dist"), join(dest, "node_modules", "@oh-my-team", "core", "dist"), {
  recursive: true,
});
cpSync(
  join(core, "package.json"),
  join(dest, "node_modules", "@oh-my-team", "core", "package.json"),
);

const pluginDep = join(plugin, "node_modules", "@opencode", "plugin");
if (!existsSync(pluginDep)) {
  throw new Error(`missing ${pluginDep}; run pnpm install first`);
}
symlinkSync(pluginDep, join(dest, "node_modules", "@opencode", "plugin"), "dir");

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
