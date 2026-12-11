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
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const realInstall = join(homedir(), ".config", "opencode", "oh-my-team-plugin");

interface Fixture {
  base: string;
  repo: string;
  dest: string;
  home: string;
}

const roots: string[] = [];

function fixture(): Fixture {
  const base = mkdtempSync(join(tmpdir(), "oh-my-team-verify-install-"));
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
  return { base, repo: fixtureRepo, dest: join(base, "plugin"), home: join(base, "home") };
}

function run(fx: Fixture, dest: string | null = fx.dest): string {
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: fx.home };
  if (dest === null) delete env.OH_MY_TEAM_PLUGIN_DIR;
  else env.OH_MY_TEAM_PLUGIN_DIR = dest;
  return execFileSync(
    process.execPath,
    [join(fx.repo, "scripts", "install-opencode.mjs"), "--no-build"],
    { env, encoding: "utf8", stdio: "pipe" },
  );
}

function runDefault(fx: Fixture): string {
  return run(fx, null);
}

function runError(fx: Fixture, dest: string | null = fx.dest): string {
  try {
    run(fx, dest);
  } catch (error) {
    const value = error as { message?: string; stderr?: Buffer };
    return `${value.message ?? ""}\n${value.stderr?.toString() ?? ""}`;
  }
  throw new Error("install unexpectedly succeeded");
}

function leftovers(fx: Fixture, dest = fx.dest): string[] {
  const prefix = basename(dest);
  return readdirSync(dirname(dest)).filter(
    (name) => name.startsWith(`${prefix}.tmp-`) || name.startsWith(`${prefix}.bak-`),
  );
}

function realHomeSnapshot(): string {
  if (!existsSync(realInstall)) return "absent";
  const info = lstatSync(realInstall);
  return `${info.ino}:${info.mtimeMs}:${info.size}`;
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe.skipIf(process.platform === "win32")("batch B verification: P2-6/SEC-09 installer", () => {
  it("installs, replaces atomically, and leaves no temp/backup directories", () => {
    const fx = fixture();
    const realBefore = realHomeSnapshot();

    run(fx);
    expect(readFileSync(join(fx.dest, "dist", "index.js"), "utf8")).toContain("v1");
    expect(existsSync(join(fx.dest, ".oh-my-team-plugin.json"))).toBe(true);
    expect(
      existsSync(join(fx.dest, "node_modules", "@oh-my-team", "core", "dist", "index.js")),
    ).toBe(true);
    expect(lstatSync(join(fx.dest, "node_modules", "@opencode", "plugin")).isSymbolicLink()).toBe(
      true,
    );
    expect(leftovers(fx)).toEqual([]);

    writeFileSync(
      join(fx.repo, "packages", "opencode", "dist", "index.js"),
      "export default 'v2';\n",
      "utf8",
    );
    run(fx);
    expect(readFileSync(join(fx.dest, "dist", "index.js"), "utf8")).toContain("v2");
    expect(existsSync(join(fx.dest, ".oh-my-team-plugin.json"))).toBe(true);
    expect(leftovers(fx)).toEqual([]);
    expect(realHomeSnapshot()).toBe(realBefore);
  });

  it("keeps the previous install when staging fails", () => {
    const fx = fixture();
    const realBefore = realHomeSnapshot();
    run(fx);
    const previous = readFileSync(join(fx.dest, "dist", "index.js"), "utf8");
    rmSync(join(fx.repo, "packages", "opencode", "dist", "index.js"), { force: true });
    expect(runError(fx)).toContain("install failed");
    expect(readFileSync(join(fx.dest, "dist", "index.js"), "utf8")).toBe(previous);
    expect(
      existsSync(join(fx.dest, "node_modules", "@oh-my-team", "core", "dist", "index.js")),
    ).toBe(true);
    expect(leftovers(fx)).toEqual([]);
    expect(realHomeSnapshot()).toBe(realBefore);
  });

  it("refuses dangerous destinations and unmarked directories", () => {
    const fx = fixture();
    const realBefore = realHomeSnapshot();

    for (const dest of ["/", fx.home, fx.repo, fx.base]) {
      expect(runError(fx, dest)).toContain("refusing to install");
    }

    mkdirSync(fx.dest, { recursive: true });
    writeFileSync(join(fx.dest, "keep.txt"), "keep\n", "utf8");
    expect(runError(fx)).toContain("not an oh-my-team install");
    expect(readFileSync(join(fx.dest, "keep.txt"), "utf8")).toBe("keep\n");

    const link = join(fx.base, "linked-dest");
    symlinkSync(fx.dest, link, "dir");
    expect(runError(fx, link)).toContain("symbolic link");

    expect(realHomeSnapshot()).toBe(realBefore);
  });

  it("uses the temporary HOME for the default destination and never writes real HOME", () => {
    const fx = fixture();
    const realBefore = realHomeSnapshot();
    runDefault(fx);
    const installed = join(fx.home, ".config", "opencode", "oh-my-team-plugin");
    expect(readFileSync(join(installed, "dist", "index.js"), "utf8")).toContain("v1");
    expect(existsSync(join(installed, ".oh-my-team-plugin.json"))).toBe(true);
    expect(realHomeSnapshot()).toBe(realBefore);
  });
});
