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
// - Codex works the same way, registered in <workspace>/.codex/hooks.json. Its file edits arrive as
//   apply_patch, whose patch text can name several files: each governed one is checked as an Edit.
// - Anything that keeps enforcement from completing blocks (exit 2): an unreadable payload, patch or
//   registry, a missing hook script, or a hook that fails in any way.
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from 'node:fs';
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
// is compared by: folded to lower case on macOS, whose default disk ignores case. A dangling symlink
// counts as existing, so realpathSync throws on it and the call blocks: its target cannot be judged.
function canonical(p) {
  let head = resolve(p);
  const rest = [];
  while (!lstatSync(head, { throwIfNoEntry: false }) && dirname(head) !== head) {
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

// Every file a Codex apply_patch call adds, changes, deletes or moves to, from the patch's own headers.
// Reads them exactly as Codex does, or a file goes unseen: lines end at \n only, Unicode white space
// (\s plus U+0085) is trimmed around a line, and extra spaces at the start of a path belong to it.
// Added and removed lines start with + or -, so patch content cannot pass for a header; an unchanged
// line that looks like one is gated too, which can only block more.
function patchedFiles(patch) {
  if (typeof patch !== 'string') return [];
  const header = /^[\s\u0085]*\*\*\* (?:Add File|Update File|Delete File|Move to): (.*?)[\s\u0085]*$/s;
  return patch.split('\n').flatMap((line) => header.exec(line)?.[1] || []);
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

  let calls; // the hook runs to make: which project, with which payload
  if (event === 'SessionStart') {
    calls = [{ path: roots[0].path, input: raw }]; // the infrastructure check is the same for every project
  } else if (payload.tool_name === 'Bash') {
    calls = roots.map(({ path }) => ({ path, input: raw }));
  } else {
    const isPatch = payload.tool_name === 'apply_patch';
    const files = isPatch ? patchedFiles(payload.tool_input?.command) : [payload.tool_input?.file_path];
    if (isPatch && files.length === 0) failClosed('Could not read which files the apply_patch call changes.');
    calls = [];
    for (const file of files) {
      if (typeof file !== 'string' || file === '') continue;
      const target = canonical(resolve(payload.cwd || process.cwd(), file));
      const root = rootOf(target.key);
      if (!root) {
        const main = linkedMainOf(target.real);
        if (main && rootOf(canonical(main).key)) {
          failClosed(`${file} is in a worktree of a governed project outside its .claude/worktrees/ folder; use that folder.`);
        }
        continue;
      }
      // The hooks match gated globs against the path as written: hand them the registered spelling.
      // They know Edit and Write, not apply_patch, so each patched file reaches them as an Edit.
      const file_path = join(root.path, target.real.slice(root.real.length + 1));
      const call = isPatch
        ? { ...payload, tool_name: 'Edit', tool_input: { file_path } }
        : { ...payload, tool_input: { ...payload.tool_input, file_path } };
      calls.push({ path: root.path, input: JSON.stringify(call) });
    }
  }

  const cwd = typeof payload.cwd === 'string' && existsSync(payload.cwd) ? payload.cwd : process.cwd();
  // Overridable downwards only, for tests.
  const limit = Math.max(1, Math.min(event === 'PreToolUse' ? 590_000 : 120_000, Number(process.env.HARNESS_ROUTER_TIMEOUT_MS || Infinity)));
  let code = 0;
  for (const { path, input } of calls) {
    const hook = join(path, '.claude', 'hooks', script);
    if (!existsSync(hook)) {
      if (event === 'SessionStart') continue;
      failClosed(`${path} is governed by harness-os but has no .claude/hooks/${script}.`);
    }
    const r = spawnSync('bash', [hook], {
      input, cwd, encoding: 'utf8', env: process.env, timeout: limit,
    });
    process.stdout.write(r.stdout ?? '');
    process.stderr.write(r.stderr ?? '');
    if (event !== 'SessionStart' && (r.error || r.status !== 0)) {
      if (r.status !== 2) process.stderr.write(`[route-hooks] ${script} for ${path} failed (exit ${r.status ?? r.error}); blocking.\n`);
      code = 2;
      // Timed out or not runnable: block now, before the agent's own limit for this router runs out.
      if (r.error) break;
    }
  }
  return code;
}

try {
  process.exit(main());
} catch (error) {
  failClosed(`Unexpected error: ${error instanceof Error ? error.message : String(error)}.`);
}
