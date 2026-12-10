import { spawn, execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const plugin = pathToFileURL(join(repoRoot, "packages/opencode")).href;
const pluginDist = pathToFileURL(join(repoRoot, "packages/opencode/dist")).href;
const withModel = process.argv.includes("--with-model") || process.env.OH_MY_TEAM_E2E === "1";
const keep = process.argv.includes("--keep");
const model = process.env.OH_MY_TEAM_MODEL ?? "opencode-go/deepseek-v4.1-flash";
const timeoutMs = Number(process.env.OH_MY_TEAM_TIMEOUT ?? 600_000);

function log(message) {
  console.log(`[live-test] ${message}`);
}

function fail(message) {
  throw new Error(message);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function cleanEnv(extra = {}, cwd) {
  const env = { ...process.env, ...extra };
  if (cwd) {
    env.PWD = cwd;
    env.OLDPWD = cwd;
    env.INIT_CWD = cwd;
  }
  for (const key of [
    "OPENCODE_SESSION_ID",
    "OPENCODE_DIRECTORY",
    "OPENCODE_SERVER",
    "OPENCODE_CONFIG_CONTENT",
    "OPENCODE_CLI_CONFIG_CONTENT",
  ]) {
    delete env[key];
  }
  return env;
}

function git(root, ...args) {
  return execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();
}

function initRepo(root) {
  git(root, "init", "-q", "-b", "main");
  git(root, "config", "user.email", "live@example.com");
  git(root, "config", "user.name", "Live Test");
  mkdirSync(join(root, ".opencode"), { recursive: true });
  writeFileSync(
    join(root, ".opencode", "opencode.jsonc"),
    `${JSON.stringify({ $schema: "https://opencode.ai/config.json", plugins: [plugin] }, null, 2)}\n`,
  );
}

function commitAll(root, message) {
  git(root, "add", "-A");
  git(root, "commit", "-qm", message);
}

async function startServer(root) {
  const port = 47000 + Math.floor(Math.random() * 1000);
  const logPath = join(tmpdir(), `oh-my-team-live-server-${process.pid}-${Date.now()}.log`);
  const output = [];
  const server = spawn("opencode", ["serve", "--port", String(port), "--print-logs"], {
    cwd: root,
    env: cleanEnv({}, root),
    stdio: ["ignore", "pipe", "pipe"],
  });
  server.stdout.on("data", (chunk) => output.push(String(chunk)));
  server.stderr.on("data", (chunk) => output.push(String(chunk)));
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    const text = output.join("");
    const match = text.match(/server password (\S+)/);
    if (match) {
      writeFileSync(logPath, text);
      return { server, port, password: match[1], output, logPath };
    }
    if (server.exitCode !== null) fail(`server exited early:\n${text}`);
    await sleep(100);
  }
  server.kill("SIGTERM");
  fail(`server did not start:\n${output.join("")}`);
}

function cli(server, args, options = {}) {
  return execFileSync("opencode", ["--server", `http://127.0.0.1:${server.port}`, ...args], {
    cwd: options.cwd,
    encoding: "utf8",
    timeout: options.timeout ?? 30_000,
    env: cleanEnv({ OPENCODE_PASSWORD: server.password }, options.cwd),
  });
}

async function waitForAgents(server, expected, cwd) {
  const deadline = Date.now() + 20_000;
  let last = "";
  while (Date.now() < deadline) {
    try {
      last = cli(server, ["api", "get", "/api/agent"], { cwd });
      const data = JSON.parse(last).data ?? [];
      const ids = new Set(data.map((agent) => agent.id));
      if (expected.every((id) => ids.has(id))) return data;
    } catch (error) {
      last = String(error);
    }
    await sleep(250);
  }
  fail(`agents not registered: ${expected.join(", ")}\n${last}`);
}

function cleanup(server, root) {
  if (server?.server && server.server.exitCode === null) {
    server.server.kill("SIGTERM");
  }
  if (!keep && root) rmSync(root, { recursive: true, force: true });
}

async function smoke() {
  const root = mkdtempSync(join(tmpdir(), "oh-my-team-live-smoke-"));
  let server;
  try {
    initRepo(root);
    const probe = join(root, ".opencode", "plugins", "probe");
    mkdirSync(probe, { recursive: true });
    writeFileSync(
      join(probe, "index.js"),
      `import { appendFileSync } from "node:fs";
import { ensureRoleAgent } from ${JSON.stringify(pluginDist + "/agents.js")};
export default {
  id: "oh-my-team-live-probe",
  async setup(ctx) {
    const result = await ensureRoleAgent(ctx, ctx.location.project.canonical, {
      role: "backend",
      title: "后端开发",
    });
    appendFileSync(${JSON.stringify(join(root, ".probe.jsonl"))}, JSON.stringify({
      result,
      canonical: ctx.location.project.canonical,
      directory: ctx.location.directory,
    }) + "\\n");
  },
};
`,
    );
    commitAll(root, "init smoke");
    server = await startServer(root);
    cli(server, ["api", "post", "/api/session", "--data", '{"title":"live-smoke"}'], { cwd: root });
    const agents = await waitForAgents(server, ["chief"], root);
    const backend = agents.find((agent) => agent.id.includes("-backend"));
    if (!backend) fail("backend role agent was not registered");
    if (backend.mode !== "primary") fail(`backend mode=${backend.mode}`);
    const permissions = backend.permissions ?? [];
    if (!permissions.some((rule) => rule.action === "subagent" && rule.effect === "deny")) {
      fail("backend agent is missing subagent deny");
    }
    const probeLog = join(root, ".probe.jsonl");
    if (existsSync(probeLog)) {
      const line = readFileSync(probeLog, "utf8").trim().split("\n").at(-1);
      if (line) log(`probe: ${line}`);
    }
    log(`smoke ok: chief + ${backend.id}`);
  } finally {
    cleanup(server, root);
  }
}

async function e2e() {
  const root = mkdtempSync(join(tmpdir(), "oh-my-team-live-e2e-"));
  let server;
  try {
    initRepo(root);
    writeFileSync(join(root, "README.md"), "# live e2e\n");
    commitAll(root, "init e2e");
    server = await startServer(root);
    const prompt = [
      "Call these tools in order, all in one execute:",
      '1. tools.spawn({base:"main",sessions:[{role:"backend",title:"后端开发",branch:"team/backend",prompt:"Create e2e.txt with content E2E and commit it. Do not push. Reply E2E_OK."}]})',
      '2. tools.wait({roles:["backend"],timeoutMs:120000})',
      '3. tools.verify({roles:["backend"],commands:["test -f e2e.txt"]})',
      '4. tools.merge({order:["backend"]})',
      '5. tools.cleanup({roles:["backend"]})',
      '6. tools.report({})',
      "Do not use the opencode-team skill and do not run these steps through shell. Use only the tools.spawn, tools.wait, tools.verify, tools.merge, tools.cleanup and tools.report tools.",
      "Return the report.",
    ].join("\n");
    log(`running model e2e with ${model}`);
    const output = cli(
      server,
      [
        "run",
        "--auto",
        "--agent",
        "chief",
        "--model",
        model,
        "--format",
        "json",
        prompt,
      ],
      { cwd: root, timeout: timeoutMs },
    );
    const result = JSON.parse(`[${output.trim().split("\n").join(",")}]`);
    const text = result
      .filter((item) => item.type === "text")
      .map((item) => item.part?.text ?? "")
      .join("\n");
    if (!existsSync(join(root, "e2e.txt"))) {
      fail(`e2e.txt was not merged\n${text.slice(-2000)}`);
    }
    if (readFileSync(join(root, "e2e.txt"), "utf8").trim() !== "E2E") {
      fail("e2e.txt has unexpected content");
    }
    const state = JSON.parse(readFileSync(join(root, ".oh-my-team", "state.json"), "utf8"));
    const session = state.sessions.find((item) => item.role === "backend");
    if (!session) fail("backend session missing from state");
    if (session.status !== "done") fail(`backend status=${session.status}`);
    if (realpathSync(session.directory) !== realpathSync(root)) {
      fail("session was not moved to project root");
    }
    if (!session.sessionID?.startsWith("ses")) fail("session was not retained");
    const worktrees = git(root, "worktree", "list", "--porcelain");
    if ((worktrees.match(/^worktree /gm) ?? []).length !== 1) {
      fail(`worktree not removed:\n${worktrees}`);
    }
    if (!git(root, "log", "--oneline", "-5").includes("backend")) {
      fail("merge commit missing");
    }
    const agentFile = join(root, ".opencode", "agents", `${session.agent}.md`);
    if (!existsSync(agentFile)) fail(`agent file missing: ${agentFile}`);
    log("e2e ok: spawn -> wait -> verify -> merge -> cleanup -> report");
  } finally {
    cleanup(server, root);
  }
}

if (!existsSync(join(repoRoot, "packages/opencode/dist/index.js"))) {
  fail("run `pnpm build` before the live test");
}

try {
  await smoke();
  if (withModel) await e2e();
  else log("model e2e skipped; pass --with-model to run it");
} catch (error) {
  console.error(`[live-test] FAILED: ${error.message}`);
  process.exitCode = 1;
}
