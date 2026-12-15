import { spawnSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const router = join(import.meta.dirname, '..', '..', 'workspace', 'route-hooks.mjs');

// A workspace with one harness-governed repo (gov) whose hook scripts are stubs that log their call, and
// one ungoverned repo (plain).
describe('workspace hook router', () => {
  let ws: string;
  let log: string;

  const stub = (name: string) => `#!/bin/bash\necho "${name} $(cat | head -c 400)" >> "$ROUTER_LOG"\nexit "\${STUB_EXIT:-0}"\n`;

  beforeEach(async () => {
    ws = await mkdtemp(join(tmpdir(), 'harness-os-ws-'));
    log = join(ws, 'calls.log');
    await writeFile(log, '');
    const hooks = join(ws, 'gov', '.claude', 'hooks');
    await mkdir(hooks, { recursive: true });
    await mkdir(join(ws, 'gov', 'src', 'sub'), { recursive: true });
    await mkdir(join(ws, 'plain', 'src'), { recursive: true });
    await writeFile(join(ws, 'gov', '.claude', 'harness.config.json'), '{}');
    for (const name of ['enforce-gate.sh', 'post-bash-revert.sh', 'check-harness-infra.sh']) {
      await writeFile(join(hooks, name), stub(name));
      await chmod(join(hooks, name), 0o755);
    }
  });

  afterEach(async () => {
    await rm(ws, { recursive: true, force: true });
  });

  const route = (event: string, payload: unknown, env: Record<string, string> = {}) =>
    spawnSync('node', [router, event], {
      input: typeof payload === 'string' ? payload : JSON.stringify({ hook_event_name: event, ...(payload as object) }),
      encoding: 'utf8',
      env: { ...process.env, CLAUDE_PROJECT_DIR: ws, ROUTER_LOG: log, ...env },
    });
  const calls = async () => (await readFile(log, 'utf8')).split('\n').filter(Boolean);

  it("sends an Edit or Write into a governed repo to that repo's enforce-gate.sh, with the payload", async () => {
    const r = route('PreToolUse', { tool_name: 'Write', cwd: ws, tool_input: { file_path: join(ws, 'gov', 'src', 'a.ts') } });
    expect(r.status).toBe(0);
    expect(await calls()).toEqual([expect.stringMatching(/^enforce-gate\.sh .*gov\/src\/a\.ts/)]);
  });

  it("passes the governed hook's block through (exit 2 and its message)", async () => {
    const r = route('PreToolUse', { tool_name: 'Edit', cwd: ws, tool_input: { file_path: join(ws, 'gov', 'src', 'a.ts') } }, { STUB_EXIT: '2' });
    expect(r.status).toBe(2);
  });

  it('leaves writes outside governed repos alone', async () => {
    const r = route('PreToolUse', { tool_name: 'Write', cwd: ws, tool_input: { file_path: join(ws, 'plain', 'src', 'a.ts') } }, { STUB_EXIT: '2' });
    expect(r.status).toBe(0);
    expect(await calls()).toEqual([]);
  });

  it("routes a write inside a governed repo's Claude Code worktree to that repo's hooks", async () => {
    const r = route('PreToolUse', { tool_name: 'Write', cwd: ws, tool_input: { file_path: join(ws, 'gov', '.claude', 'worktrees', 'w', 'src', 'a.ts') } }, { STUB_EXIT: '2' });
    expect(r.status).toBe(2);
  });

  it('routes a Bash call whose shell sits inside a governed repo, before and after', async () => {
    const cwd = join(ws, 'gov', 'src', 'sub');
    expect(route('PreToolUse', { tool_name: 'Bash', cwd, tool_input: { command: 'npm test' } }).status).toBe(0);
    expect(route('PostToolUse', { tool_name: 'Bash', cwd, tool_input: { command: 'npm test' } }).status).toBe(0);
    expect(route('PostToolUseFailure', { tool_name: 'Bash', cwd, tool_input: { command: 'npm test' } }).status).toBe(0);
    expect((await calls()).map((c) => c.split(' ')[0])).toEqual(['enforce-gate.sh', 'post-bash-revert.sh', 'post-bash-revert.sh']);
  });

  it('routes a Bash call from the workspace root that names a governed repo as a path, and only then', async () => {
    for (const command of ['cp x gov/src/a.ts', 'git -C gov status', 'cd gov', 'echo > "gov/src/a.ts"', 'ls ./gov']) {
      route('PreToolUse', { tool_name: 'Bash', cwd: ws, tool_input: { command } });
    }
    expect(await calls()).toHaveLength(5);
    for (const command of ['ls plain', 'echo governance', 'ls govx/src', 'echo mygov/x']) {
      route('PreToolUse', { tool_name: 'Bash', cwd: ws, tool_input: { command } });
    }
    expect(await calls()).toHaveLength(5);
  });

  it('fails closed on a payload it cannot read', async () => {
    expect(route('PreToolUse', 'not json').status).toBe(2);
  });

  it("runs a governed repo's session-start check once", async () => {
    expect(route('SessionStart', { cwd: ws }).status).toBe(0);
    expect((await calls()).map((c) => c.split(' ')[0])).toEqual(['check-harness-infra.sh']);
  });
});
