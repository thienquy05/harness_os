#!/usr/bin/env node
// Workspace hook router: lets Claude Code start in the folder that holds several repos (the workspace)
// and still be governed inside each harness-os project. Claude Code loads hooks only from the folder it
// was launched in, so a project's own .claude/settings.json does nothing for a session started one level
// up. Registered in <workspace>/.claude/settings.json, this hands each call to the hook scripts of the
// governed repo it touches (<workspace>/<repo>/.claude/hooks/), with the same payload. Those scripts find
// their project from their own location, never from the launch folder, so they judge the call exactly as
// they would in a session started inside the repo.
//
// What counts as touching a repo: an Edit/Write file inside it (worktrees included), or a Bash call whose
// shell sits inside it or whose command names it as a path. ponytail: a Bash command that reaches a repo
// without naming it (a script, a variable) is not routed; the repo's own tests and reviews still apply.
// Start Claude inside the repo when that matters.
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';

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

const event = process.argv[2] ?? '';
const raw = readFileSync(0, 'utf8');
let payload;
try {
  payload = JSON.parse(raw);
} catch {
  failClosed('Could not read the hook payload.');
}

const root = resolve(process.env.CLAUDE_PROJECT_DIR || payload.cwd || process.cwd());
let governed = [];
try {
  governed = readdirSync(root, { withFileTypes: true })
    .filter((d) => d.isDirectory() && existsSync(join(root, d.name, '.claude', 'harness.config.json'))
      && existsSync(join(root, d.name, '.claude', 'hooks', 'enforce-gate.sh')))
    .map((d) => d.name);
} catch {
  failClosed(`Could not list ${root}.`);
}

// The governed repo a path lies in (relative paths from the shell's folder), or null.
const repoOf = (path) => {
  if (typeof path !== 'string' || path === '') return null;
  const rel = relative(root, resolve(payload.cwd || root, path));
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) return null;
  const top = rel.split(sep)[0];
  return governed.includes(top) ? top : null;
};
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// Governed repos a Bash command names as a path segment (gov, ./gov, gov/src, ~/projects/gov).
const named = (command) =>
  governed.filter((name) => new RegExp(`(^|[\\s'"=(:/])${escapeRe(name)}([/\\s'";)&|]|$)`).test(command));

const script = SCRIPTS[event];
if (!script) process.exit(0);

let targets = [];
if (event === 'SessionStart') {
  targets = governed.slice(0, 1); // the infrastructure check is the same for every governed repo
} else {
  const input = payload.tool_input ?? {};
  targets = payload.tool_name === 'Bash'
    ? [repoOf(payload.cwd), ...named(String(input.command ?? ''))]
    : [repoOf(input.file_path ?? input.notebook_path)];
  targets = [...new Set(targets.filter(Boolean))];
}

let code = 0;
for (const repo of targets) {
  const hook = join(root, repo, '.claude', 'hooks', script);
  if (!existsSync(hook)) {
    if (event === 'SessionStart') continue;
    failClosed(`${repo} is governed by harness-os but has no .claude/hooks/${script}.`);
  }
  const cwd = typeof payload.cwd === 'string' && existsSync(payload.cwd) ? payload.cwd : root;
  const r = spawnSync('bash', [hook], { input: raw, cwd, encoding: 'utf8', env: process.env });
  process.stdout.write(r.stdout ?? '');
  process.stderr.write(r.stderr ?? '');
  if (r.error || r.status === null) failClosed(`${script} for ${repo} did not finish.`);
  if (r.status === 2) code = 2;
  else if (r.status !== 0 && code === 0) code = r.status;
}
process.exit(code);
