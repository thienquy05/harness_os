import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { toHostFilePath, toHostPath } from '@harness-os/core';

/** Tool arguments that hold paths inside the project named by `project_path`. */
const FILE_LIST_ARGS = ['touched_paths', 'files'] as const;

/**
 * A tool call from a Claude Code session on Windows names its project with a Windows path; the gate
 * daemon keys the same project by its WSL form (toHostPath). Converting here, once for every tool,
 * keeps both on one `project_path`.
 */
export function canonicalizeToolArgs<T>(args: T): T {
  if (args === null || typeof args !== 'object') return args;
  const input = args as Record<string, unknown>;
  const projectPath = input.project_path;
  if (typeof projectPath !== 'string') return args;

  const output: Record<string, unknown> = { ...input, project_path: toHostPath(projectPath) };
  for (const key of FILE_LIST_ARGS) {
    const files = input[key];
    if (Array.isArray(files)) {
      output[key] = files.map((file: unknown) => (typeof file === 'string' ? toHostFilePath(projectPath, file) : file));
    }
  }
  return output as T;
}

/** Every tool registered on `server` after this call receives canonicalizeToolArgs' form of its arguments. */
export function useHostPaths(server: McpServer): void {
  const register = server.registerTool.bind(server) as (...params: unknown[]) => unknown;
  const wrapped = (name: string, config: unknown, handler: (...params: unknown[]) => unknown) =>
    register(name, config, (args: unknown, ...rest: unknown[]) => handler(canonicalizeToolArgs(args), ...rest));
  (server as unknown as { registerTool: typeof wrapped }).registerTool = wrapped;
}
