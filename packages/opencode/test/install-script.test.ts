import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

interface Fixture {
  base: string;
  repo: string;
  dest: string;
  home: string;
}

const roots: string[] = [];

function fixture(): Fixture {
  const base = mkdtempSync(join(tmpdir(), "oh-my-team-install-"));
  roots.push(base);
  const fixtureRepo = join(base, "repo");
  const plugin = join(fixtureRepo, "packages", "opencode");
  const core = join(fixtureRepo, "packages", "core");
  mkdirSync(join(fixtureRepo, "scripts"), { recursive: true });
  mkdirSync(join(plugin, "dist"), { recursive: true });
  mkdirSync(join(plugin, "node_modules", "@opencode", "plugin"), { recursive: true });
  mkdirSync(join(core, "dist"), { recursive: true });
  writeFileSync(join(plugin, "dist", "index.js"), "export default 'v1';\n", "utf8");
  writeFileSync(join(plugin, "package.json"), '{"name":"@oh-my-team/opencode"}\n', "utf8");
  writeFileSync(join(core, "dist", "index.js"), "export const core = 1;\n", "utf8");
  writeFileSync(join(core, "package.json"), '{"name":"@oh-my-team/core"}\n', "utf8");
  writeFileSync(join(plugin, "node_modules", "@opencode", "plugin", "package.json"), "{}\n");
  copyFileSync(
    join(repo, "scripts", "install-opencode.mjs"),
    join(fixtureRepo, "scripts", "install-opencode.mjs"),
  );
  return {
    base,
    repo: fixtureRepo,
    dest: join(base, "plugin"),
    home: join(base, "home"),
  };
}

function run(fx: Fixture, dest = fx.dest): string {
  return execFileSync(
    process.execPath,
    [join(fx.repo, "scripts", "install-opencode.mjs"), "--no-build"],
    {
      env: { ...process.env, HOME: fx.home, OH_MY_TEAM_PLUGIN_DIR: dest },
      encoding: "utf8",
      stdio: "pipe",
    },
  );
}

function runError(fx: Fixture, dest = fx.dest): string {
  try {
    run(fx, dest);
  } catch (error) {
    const value = error as { message?: string; stderr?: Buffer };
    return `${value.message ?? ""}\n${value.stderr?.toString() ?? ""}`;
  }
  throw new Error("install unexpectedly succeeded");
}

function leftovers(fx: Fixture): string[] {
  return readdirSync(dirname(fx.dest)).filter(
    (name) => name.startsWith(`${fx.dest.split("/").pop()}.tmp-`) ||
      name.startsWith(`${fx.dest.split("/").pop()}.bak-`),
  );
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe.skipIf(process.platform === "win32")("install script safety", () => {
  it("installs into a marker-owned directory and replaces it atomically", () => {
    const fx = fixture();
    run(fx);
    expect(readFileSync(join(fx.dest, "dist", "index.js"), "utf8")).toContain("v1");
    expect(existsSync(join(fx.dest, ".oh-my-team-plugin.json"))).toBe(true);
    expect(existsSync(join(fx.dest, "node_modules", "@oh-my-team", "core", "dist", "index.js"))).toBe(true);
    expect(lstatSync(join(fx.dest, "node_modules", "@opencode", "plugin")).isSymbolicLink()).toBe(true);
    expect(leftovers(fx)).toEqual([]);

    writeFileSync(join(fx.repo, "packages", "opencode", "dist", "index.js"), "export default 'v2';\n");
    run(fx);
    expect(readFileSync(join(fx.dest, "dist", "index.js"), "utf8")).toContain("v2");
    expect(existsSync(join(fx.dest, ".oh-my-team-plugin.json"))).toBe(true);
    expect(leftovers(fx)).toEqual([]);
  });

  it("keeps the previous install when staging fails", () => {
    const fx = fixture();
    run(fx);
    const previous = readFileSync(join(fx.dest, "dist", "index.js"), "utf8");
    rmSync(join(fx.repo, "packages", "core", "dist"), { recursive: true, force: true });

    expect(runError(fx)).toContain("install failed");
    expect(readFileSync(join(fx.dest, "dist", "index.js"), "utf8")).toBe(previous);
    expect(existsSync(join(fx.dest, "node_modules", "@oh-my-team", "core", "dist", "index.js"))).toBe(true);
    expect(leftovers(fx)).toEqual([]);
  });

  it("refuses dangerous destinations and unknown existing directories", () => {
    const fx = fixture();
    for (const dest of ["/", fx.home, fx.repo]) {
      expect(runError(fx, dest)).toContain("refusing to install");
    }

    mkdirSync(fx.dest, { recursive: true });
    writeFileSync(join(fx.dest, "keep.txt"), "keep\n", "utf8");
    expect(runError(fx)).toContain("not an oh-my-team install");
    expect(existsSync(join(fx.dest, "keep.txt"))).toBe(true);
  });
});
