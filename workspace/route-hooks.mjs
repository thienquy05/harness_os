#!/usr/bin/env node
// Workspace hook router: lets Claude Code start in the folder that holds several repos (the workspace)
// and still be governed inside each harness-os project. Claude Code loads hooks only from the folder a
// session starts in, so a project's own .claude/settings.json does nothing for a session started one
// level up. Registered in <workspace>/.claude/settings.json, this hands each call to the hook scripts of
// the governed projects (<project>/.claude/hooks/), with the same payload. Those scripts find their
// project from their own location, so they judge the call exactly as in a session started inside it.
//
// - Which projects are governed comes from a registry next to this script (governed.json, or
//   HARNESS_ROUTER_REGISTRY), not from files inside the projects: deleting a project's hooks must block,
//   not unregister it. Install this script and the registry where the agent cannot write (~/.claude/hooks).
// - Every Bash call goes to every governed project's hooks: command text cannot show which project a
//   program will touch. An Edit/Write goes to the project its real path lies in (symlinks resolved,
//   case-insensitive on macOS).
// - Anything that keeps enforcement from completing blocks (exit 2): an unreadable payload or registry,
//   a missing hook script, or a hook that fails in any way.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPTS = {
  SessionStart: 'check-harness-infra.sh',
  PreToolUse: 'enforce-gate.sh',
  PostToolUse: 'post-bash-revert.sh',
  PostToolUseFailure: 'post-bash-revert.sh',
};

function failClosed(message) {
  process.stderr.write(`[route-hooks] ${message} Failing closed.\n`);
  process.exit(2);
}

// The real path of p: its nearest existing ancestor resolved through symlinks, plus the rest; folded to
// lower case on macOS, whose default disk ignores case.
function canonical(p) {
  let head = resolve(p);
  const rest = [];
  while (!existsSync(head) && dirname(head) !== head) {
    rest.unshift(basename(head));
    head = dirname(head);
  }
  const real = join(realpathSync(head), ...rest);
  return process.platform === 'darwin' ? real.toLowerCase() : real;
}

function main() {
  const event = process.argv[2] ?? '';
  const script = SCRIPTS[event];
  const raw = readFileSync(0, 'utf8');
  let payload;
  try {
    payload = JSON.parse(raw);
  } catch {
    failClosed('Could not read the hook payload.');
  }
  if (!script) return 0;

  const registryPath = process.env.HARNESS_ROUTER_REGISTRY || join(dirname(fileURLToPath(import.meta.url)), 'governed.json');
  let projects;
  try {
    projects = JSON.parse(readFileSync(registryPath, 'utf8')).projects;
    if (!Array.isArray(projects) || !projects.every((p) => typeof p === 'string' && p.startsWith('/'))) throw new Error();
  } catch {
    failClosed(`Could not read the governed-project registry ${registryPath} ({"projects": ["/abs/path", ...]}).`);
  }
  const roots = projects.map((path) => ({ path, key: canonical(path) }));

  let targets;
  if (event === 'SessionStart') {
    targets = roots.slice(0, 1); // the infrastructure check is the same for every project
  } else if (payload.tool_name === 'Bash') {
    targets = roots;
  } else {
    const file = payload.tool_input?.file_path;
    if (typeof file !== 'string' || file === '') return 0;
    const key = canonical(resolve(payload.cwd || process.cwd(), file));
    targets = roots.filter((r) => key === r.key || key.startsWith(`${r.key}${sep}`));
  }

  const cwd = typeof payload.cwd === 'string' && existsSync(payload.cwd) ? payload.cwd : process.cwd();
  let code = 0;
  for (const { path } of targets) {
    const hook = join(path, '.claude', 'hooks', script);
    if (!existsSync(hook)) {
      if (event === 'SessionStart') continue;
      failClosed(`${path} is governed by harness-os but has no .claude/hooks/${script}.`);
    }
    const r = spawnSync('bash', [hook], { input: raw, cwd, encoding: 'utf8', env: process.env });
    process.stdout.write(r.stdout ?? '');
    process.stderr.write(r.stderr ?? '');
    if (event !== 'SessionStart' && (r.error || r.status !== 0)) {
      if (r.status !== 2) process.stderr.write(`[route-hooks] ${script} for ${path} failed (exit ${r.status ?? r.error}); blocking.\n`);
      code = 2;
    }
  }
  return code;
}

try {
  process.exit(main());
} catch (error) {
  failClosed(`Unexpected error: ${error instanceof Error ? error.message : String(error)}.`);
}
