import { spawnSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const router = join(import.meta.dirname, '..', '..', 'workspace', 'route-hooks.mjs');

// A workspace with one registered harness project (gov) whose hook scripts are stubs that log their call,
// one plain repo, and one repo that looks governed but is not in the registry (unlisted).
describe('workspace hook router', () => {
  let ws: string;
  let log: string;
  let registry: string;

  const stub = (name: string) => `#!/bin/bash\necho "${name} $(cat | head -c 400)" >> "$ROUTER_LOG"\nexit "\${STUB_EXIT:-0}"\n`;

  async function project(name: string) {
    const hooks = join(ws, name, '.claude', 'hooks');
    await mkdir(hooks, { recursive: true });
    await mkdir(join(ws, name, 'src'), { recursive: true });
    await writeFile(join(ws, name, '.claude', 'harness.config.json'), '{}');
    for (const script of ['enforce-gate.sh', 'post-bash-revert.sh', 'check-harness-infra.sh']) {
      await writeFile(join(hooks, script), stub(`${name}:${script}`));
      await chmod(join(hooks, script), 0o755);
    }
  }

  beforeEach(async () => {
    ws = await mkdtemp(join(tmpdir(), 'harness-os-ws-'));
    log = join(ws, 'calls.log');
    registry = join(ws, 'registry.json');
    await writeFile(log, '');
    await project('gov');
    await project('unlisted');
    await mkdir(join(ws, 'plain', 'src'), { recursive: true });
    await writeFile(registry, JSON.stringify({ projects: [join(ws, 'gov')] }));
  });

  afterEach(async () => {
    await rm(ws, { recursive: true, force: true });
  });

  const route = (event: string, payload: unknown, env: Record<string, string> = {}) =>
    spawnSync('node', [router, event], {
      input: typeof payload === 'string' ? payload : JSON.stringify({ hook_event_name: event, ...(payload as object) }),
      encoding: 'utf8',
      env: { ...process.env, CLAUDE_PROJECT_DIR: ws, ROUTER_LOG: log, HARNESS_ROUTER_REGISTRY: registry, ...env },
    });
  const calls = async () => (await readFile(log, 'utf8')).split('\n').filter(Boolean).map((c) => c.split(' ')[0]);
  const write = (file: string, env: Record<string, string> = {}) =>
    route('PreToolUse', { tool_name: 'Write', cwd: ws, tool_input: { file_path: file } }, env);

  it("sends an Edit or Write into a registered project to its enforce-gate.sh, with the payload", async () => {
    expect(write(join(ws, 'gov', 'src', 'a.ts')).status).toBe(0);
    expect((await readFile(log, 'utf8'))).toMatch(/^gov:enforce-gate\.sh .*gov\/src\/a\.ts/);
  });

  it('blocks when the hook blocks, and when it fails any other way', () => {
    expect(write(join(ws, 'gov', 'src', 'a.ts'), { STUB_EXIT: '2' }).status).toBe(2);
    expect(write(join(ws, 'gov', 'src', 'a.ts'), { STUB_EXIT: '1' }).status).toBe(2);
  });

  it('leaves writes outside registered projects alone, even where a project looks governed', async () => {
    expect(write(join(ws, 'plain', 'src', 'a.ts'), { STUB_EXIT: '2' }).status).toBe(0);
    expect(write(join(ws, 'unlisted', 'src', 'a.ts'), { STUB_EXIT: '2' }).status).toBe(0);
    expect(await calls()).toEqual([]);
  });

  it('finds the project behind worktree paths, symlinked aliases and new files in new folders', async () => {
    await symlink(join(ws, 'gov'), join(ws, 'alias'));
    for (const file of [
      join(ws, 'gov', '.claude', 'worktrees', 'w', 'src', 'a.ts'),
      join(ws, 'alias', 'src', 'a.ts'),
      join(ws, 'gov', 'new', 'deeper', 'a.ts'),
    ]) {
      expect(write(file, { STUB_EXIT: '2' }).status).toBe(2);
    }
  });

  it.runIf(process.platform === 'darwin')('finds the project behind a case-variant path (case-insensitive disk)', () => {
    expect(write(join(ws, 'GOV', 'src', 'a.ts'), { STUB_EXIT: '2' }).status).toBe(2);
  });

  // The project's hooks match gated globs against the path as written, so they get it in the registered
  // spelling: an alias or case variant must not turn src/a.ts into ../alias/src/a.ts or SRC/a.ts.
  it("hands the hook the file in the project's registered spelling", async () => {
    await symlink(join(ws, 'gov'), join(ws, 'alias'));
    write(join(ws, 'alias', 'src', 'a.ts'));
    if (process.platform === 'darwin') write(join(ws, 'GOV', 'src', 'b.ts'));
    const logged = await readFile(log, 'utf8');
    expect(logged).toContain(`"file_path":"${join(ws, 'gov', 'src', 'a.ts')}"`);
    if (process.platform === 'darwin') expect(logged).toContain(`"file_path":"${join(ws, 'gov', 'src', 'b.ts')}"`);
  });

  it('blocks a write into a worktree of a governed project that lives outside the project', async () => {
    const admin = join(ws, 'gov', '.git', 'worktrees', 'x');
    await mkdir(admin, { recursive: true });
    await writeFile(join(admin, 'commondir'), '../..\n');
    await mkdir(join(ws, 'outside', 'src'), { recursive: true });
    await writeFile(join(ws, 'outside', '.git'), `gitdir: ${admin}\n`);
    expect(write(join(ws, 'outside', 'src', 'a.ts')).status).toBe(2);
  });

  it("sends every Bash call to every registered project's hooks, wherever its shell and whatever it names", async () => {
    const commands: Array<[string, string]> = [
      [ws, 'ls plain'],
      [ws, 'python3 -c "from pathlib import Path; (Path(\'go\' + \'v\') / \'src/a.ts\').write_text(\'x\')"'],
      [join(ws, 'plain'), 'cd .. && for d in */; do touch "$d/src/x.ts"; done'],
    ];
    for (const [cwd, command] of commands) {
      expect(route('PreToolUse', { tool_name: 'Bash', cwd, tool_input: { command } }).status).toBe(0);
      expect(route('PostToolUse', { tool_name: 'Bash', cwd, tool_input: { command } }).status).toBe(0);
    }
    expect(await calls()).toEqual(Array(3).fill(['gov:enforce-gate.sh', 'gov:post-bash-revert.sh']).flat());
  });

  it('blocks when a registered project has lost a hook script', async () => {
    await unlink(join(ws, 'gov', '.claude', 'hooks', 'enforce-gate.sh'));
    expect(write(join(ws, 'gov', 'src', 'a.ts')).status).toBe(2);
    expect(route('PreToolUse', { tool_name: 'Bash', cwd: ws, tool_input: { command: 'ls' } }).status).toBe(2);
    await unlink(join(ws, 'gov', '.claude', 'hooks', 'post-bash-revert.sh'));
    expect(route('PostToolUse', { tool_name: 'Bash', cwd: ws, tool_input: { command: 'ls' } }).status).toBe(2);
  });

  it('fails closed without a readable, non-empty registry or payload', async () => {
    expect(route('PreToolUse', 'not json').status).toBe(2);
    await writeFile(registry, JSON.stringify({ projects: [] }));
    expect(route('PreToolUse', { tool_name: 'Bash', cwd: ws, tool_input: { command: 'ls' } }).status).toBe(2);
    expect(route('PreToolUse', { tool_name: 'Bash', cwd: ws, tool_input: { command: 'ls' } }, { HARNESS_ROUTER_REGISTRY: join(ws, 'missing.json') }).status).toBe(2);
  });

  it("runs a registered project's session-start check once", async () => {
    expect(route('SessionStart', { cwd: ws }).status).toBe(0);
    expect(await calls()).toEqual(['gov:check-harness-infra.sh']);
  });
});
