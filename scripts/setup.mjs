#!/usr/bin/env node
// One-time setup: registers the bridge with Claude Code and prints the pairing key.
// Usage: npm run setup [-- --scope user|local|project] [-- --no-register]
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const bridge = path.join(root, "server", "index.js");
const args = process.argv.slice(2);
const scope = args.includes("--scope") ? args[args.indexOf("--scope") + 1] : "user";
const register = !args.includes("--no-register");
const RELEASE = "https://github.com/grapedjuice/claude-for-zen/releases/latest/download/claude-for-zen.xpi";

const tty = process.stdout.isTTY;
const c = (code) => (s) => (tty ? `\x1b[${code}m${s}\x1b[0m` : s);
const bold = c(1), dim = c(2), green = c(32), yellow = c(33), orange = c("38;5;173");
const step = (n, title) => console.log(`\n${orange(`${n}.`)} ${bold(title)}`);

if (!["user", "local", "project"].includes(scope)) {
  console.error(`Unknown --scope "${scope}". Use user, local or project.`);
  process.exit(1);
}
const [major] = process.versions.node.split(".").map(Number);
if (major < 18) {
  console.error(`Node.js 18 or newer is required (you have ${process.versions.node}).`);
  process.exit(1);
}

// On Windows `claude` may be a .cmd shim, which needs a shell; quote everything ourselves.
const quote = (a) => (/[\s"]/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a);
const claude = (...a) => spawnSync(["claude", ...a].map(quote).join(" "), { shell: true, encoding: "utf8" });

console.log(bold("\nClaude for Zen setup"));

step(1, "Register the bridge with Claude Code");
const addCmd = `claude mcp add --scope ${scope} zen-browser -- node ${quote(bridge)}`;
if (!register) {
  console.log(`  Skipped. To register it yourself, run:\n\n    ${addCmd}`);
} else if (claude("--version").status !== 0) {
  console.log(yellow("  Couldn't find the `claude` command.") + " Install Claude Code, then run:\n\n    " + addCmd);
} else {
  claude("mcp", "remove", "--scope", scope, "zen-browser"); // replace any older registration
  const res = claude("mcp", "add", "--scope", scope, "zen-browser", "--", "node", bridge);
  if (res.status === 0) {
    console.log(green("  ✓ ") + `Registered "zen-browser" (${scope} scope) → ${dim(bridge)}`);
  } else {
    console.log(yellow("  Registration failed:") + `\n${(res.stderr || res.stdout).trim()}\n\n  Try running it yourself:\n\n    ${addCmd}`);
  }
}

step(2, "Install the extension in Zen");
console.log(`  a. Open ${bold("about:config")} and set ${bold("xpinstall.signatures.required")} to ${bold("false")}.`);
console.log(`  b. Download ${dim(RELEASE)}`);
console.log(`  c. Open ${bold("about:addons")} → gear icon → ${bold("Install Add-on From File…")} and pick the .xpi.`);

step(3, "Pair the extension with Claude Code");
const pair = spawnSync(process.execPath, [bridge, "--pair"], { encoding: "utf8" });
const key = pair.stdout.match(/[0-9a-f]{64}/)?.[0];
if (!key) {
  console.error(yellow("  Couldn't create the pairing key:") + `\n${pair.stderr || pair.stdout}`);
  process.exit(1);
}
console.log(`  Click the Claude for Zen toolbar button in Zen and paste this key:\n\n    ${bold(key)}\n`);
console.log(dim("  (Shown again any time with `npm run pair`. Keep it private.)"));

step(4, "Restart Claude Code");
console.log(`  Then ask it something like ${bold('"open my GitHub notifications in Zen and summarize them"')}.\n`);
