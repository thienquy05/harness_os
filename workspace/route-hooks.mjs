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
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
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

// p's real path (its nearest existing ancestor resolved through symlinks, plus the rest) and the key it
// is compared by: folded to lower case on macOS, whose default disk ignores case.
function canonical(p) {
  let head = resolve(p);
  const rest = [];
  while (!existsSync(head) && dirname(head) !== head) {
    rest.unshift(basename(head));
    head = dirname(head);
  }
  const real = join(realpathSync.native(head), ...rest);
  return { real, key: process.platform === 'darwin' ? real.toLowerCase() : real };
}

// The main checkout of the linked git worktree p lies in, or null: from the nearest .git file's gitdir
// and its commondir (git's own layout).
function linkedMainOf(p) {
  for (let dir = dirname(p); dirname(dir) !== dir; dir = dirname(dir)) {
    const dotGit = join(dir, '.git');
    if (!existsSync(dotGit)) continue;
    if (!statSync(dotGit).isFile()) return null;
    try {
      const admin = resolve(dir, /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGit, 'utf8'))?.[1]?.trim() ?? '');
      return dirname(resolve(admin, readFileSync(join(admin, 'commondir'), 'utf8').trim()));
    } catch {
      return null; // a submodule or other .git file without a commondir: not a linked worktree
    }
  }
  return null;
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
    if (!Array.isArray(projects) || projects.length === 0 || !projects.every((p) => typeof p === 'string' && p.startsWith('/'))) {
      throw new Error();
    }
  } catch {
    failClosed(`Could not read the governed-project registry ${registryPath} ({"projects": ["/abs/path", ...]}).`);
  }
  const roots = projects.map((path) => ({ path, ...canonical(path) }));
  const rootOf = (key) => roots.find((r) => key === r.key || key.startsWith(`${r.key}${sep}`));
  let input = raw;

  let targets;
  if (event === 'SessionStart') {
    targets = roots.slice(0, 1); // the infrastructure check is the same for every project
  } else if (payload.tool_name === 'Bash') {
    targets = roots;
  } else {
    const file = payload.tool_input?.file_path;
    if (typeof file !== 'string' || file === '') return 0;
    const target = canonical(resolve(payload.cwd || process.cwd(), file));
    const root = rootOf(target.key);
    if (!root) {
      const main = linkedMainOf(target.real);
      if (main && rootOf(canonical(main).key)) {
        failClosed(`${file} is in a worktree of a governed project outside its .claude/worktrees/ folder; use that folder.`);
      }
      return 0;
    }
    // The hooks match gated globs against the path as written: hand them the registered spelling.
    payload.tool_input.file_path = join(root.path, target.real.slice(root.real.length + 1));
    input = JSON.stringify(payload);
    targets = [root];
  }

  const cwd = typeof payload.cwd === 'string' && existsSync(payload.cwd) ? payload.cwd : process.cwd();
  let code = 0;
  for (const { path } of targets) {
    const hook = join(path, '.claude', 'hooks', script);
    if (!existsSync(hook)) {
      if (event === 'SessionStart') continue;
      failClosed(`${path} is governed by harness-os but has no .claude/hooks/${script}.`);
    }
    const r = spawnSync('bash', [hook], {
      input, cwd, encoding: 'utf8', env: process.env, timeout: event === 'PreToolUse' ? 590_000 : 120_000,
    });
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
