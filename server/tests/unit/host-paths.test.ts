import { describe, expect, it, vi } from 'vitest';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { canonicalizeToolArgs, useHostPaths } from '../../src/host-paths.js';

describe('canonicalizeToolArgs', () => {
  it('turns a Windows project_path and its file lists into their WSL form', () => {
    expect(
      canonicalizeToolArgs({
        project_path: 'C:\\Users\\dev\\projects\\App',
        touched_paths: ['src\\a.ts', 'c:\\users\\dev\\projects\\app\\src\\b.ts'],
        files: ['C:\\Users\\dev\\projects\\App\\c.ts'],
        title: 'unchanged',
      }),
    ).toEqual({
      project_path: '/mnt/c/Users/dev/projects/App',
      touched_paths: ['src/a.ts', '/mnt/c/Users/dev/projects/App/src/b.ts'],
      files: ['/mnt/c/Users/dev/projects/App/c.ts'],
      title: 'unchanged',
    });
  });

  it('leaves POSIX arguments and arguments without a project_path unchanged', () => {
    const posix = { project_path: '/home/dev/projects/App', files: ['src/a.ts'] };
    expect(canonicalizeToolArgs(posix)).toEqual(posix);
    expect(canonicalizeToolArgs({ spec: 'x' })).toEqual({ spec: 'x' });
    expect(canonicalizeToolArgs(undefined)).toBeUndefined();
  });
});

describe('useHostPaths', () => {
  it('makes every tool registered afterwards receive canonical arguments', async () => {
    const handlers: Array<(args: unknown, extra: unknown) => unknown> = [];
    const server = {
      registerTool: vi.fn((_name: string, _config: unknown, handler: (args: unknown, extra: unknown) => unknown) => {
        handlers.push(handler);
      }),
    };
    useHostPaths(server as unknown as McpServer);

    const seen = vi.fn();
    server.registerTool('audit_report', {}, (args: unknown) => seen(args));
    await handlers[0]({ project_path: 'C:\\Users\\dev\\projects\\App' }, {});
    expect(seen).toHaveBeenCalledWith({ project_path: '/mnt/c/Users/dev/projects/App' });
  });
});
