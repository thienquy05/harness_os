import { afterEach, describe, expect, it, vi } from 'vitest';
import { resolveProjectFsPath, toHostFilePath, toHostPath } from './project-path.js';

describe('toHostPath', () => {
  it('turns a Windows drive path into the same folder seen from WSL', () => {
    expect(toHostPath('C:\\Users\\dev\\projects\\App')).toBe('/mnt/c/Users/dev/projects/App');
    expect(toHostPath('d:/work/App/')).toBe('/mnt/d/work/App');
  });

  it('leaves POSIX and relative paths unchanged', () => {
    expect(toHostPath('/home/dev/projects/App')).toBe('/home/dev/projects/App');
    expect(toHostPath('src/a.ts')).toBe('src/a.ts');
  });
});

describe('toHostFilePath', () => {
  const project = 'C:\\Users\\dev\\projects\\App';

  it("spells a file inside a Windows project with the project's own spelling, whatever its case", () => {
    expect(toHostFilePath(project, 'c:\\users\\DEV\\Projects\\app\\src\\a.ts')).toBe(
      '/mnt/c/Users/dev/projects/App/src/a.ts',
    );
  });

  it('keeps a file outside the project outside it', () => {
    expect(toHostFilePath(project, 'C:\\Users\\dev\\projects\\Other\\a.ts')).toBe('/mnt/c/Users/dev/projects/Other/a.ts');
    expect(toHostFilePath(project, 'D:\\App\\a.ts')).toBe('/mnt/d/App/a.ts');
  });

  it('turns a relative file under a Windows project into forward slashes', () => {
    expect(toHostFilePath(project, 'src\\main\\a.ts')).toBe('src/main/a.ts');
  });

  it('leaves files of a POSIX project unchanged', () => {
    expect(toHostFilePath('/home/dev/projects/App', '/home/dev/projects/App/src/a.ts')).toBe(
      '/home/dev/projects/App/src/a.ts',
    );
    expect(toHostFilePath('/home/dev/projects/App', 'src/a.ts')).toBe('src/a.ts');
  });
});

describe('resolveProjectFsPath', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('passes the path through unchanged when not running in the translating container', () => {
    expect(resolveProjectFsPath('/home/dev/projects/ApexTrade')).toBe('/home/dev/projects/ApexTrade');
  });

  it('translates a host path to its container-local workspaces path when both env vars are set', () => {
    vi.stubEnv('HARNESS_WORKSPACES_ROOT', '/workspaces');
    vi.stubEnv('HARNESS_HOST_PROJECTS_ROOT', '/home/dev/projects');
    expect(resolveProjectFsPath('/home/dev/projects/ApexTrade')).toBe('/workspaces/ApexTrade');
  });

  it('throws when the project path is outside the configured projects root', () => {
    vi.stubEnv('HARNESS_WORKSPACES_ROOT', '/workspaces');
    vi.stubEnv('HARNESS_HOST_PROJECTS_ROOT', '/home/dev/projects');
    expect(() => resolveProjectFsPath('/etc/passwd')).toThrow(/outside the configured projects root/);
  });

  describe('with extra roots (HARNESS_EXTRA_PROJECT_ROOTS)', () => {
    const stubRoots = () => {
      vi.stubEnv('HARNESS_WORKSPACES_ROOT', '/workspaces');
      vi.stubEnv('HARNESS_HOST_PROJECTS_ROOT', '/home/dev/projects');
      vi.stubEnv('HARNESS_EXTRA_PROJECT_ROOTS', '/mnt/c/Users/dev/projects=/workspaces-win;/srv/more=/workspaces-more');
    };

    it('translates a project under an extra root to its container path', () => {
      stubRoots();
      expect(resolveProjectFsPath('/mnt/c/Users/dev/projects/App')).toBe('/workspaces-win/App');
      expect(resolveProjectFsPath('/srv/more/Thing')).toBe('/workspaces-more/Thing');
    });

    it('accepts the Windows spelling of a project under an extra root', () => {
      stubRoots();
      expect(resolveProjectFsPath('C:\\Users\\dev\\projects\\App')).toBe('/workspaces-win/App');
    });

    it('still uses the main root, and still throws outside every root', () => {
      stubRoots();
      expect(resolveProjectFsPath('/home/dev/projects/ApexTrade')).toBe('/workspaces/ApexTrade');
      expect(() => resolveProjectFsPath('/mnt/c/Windows/App')).toThrow(/outside the configured projects root/);
    });

    it('refuses a malformed entry instead of ignoring it', () => {
      stubRoots();
      vi.stubEnv('HARNESS_EXTRA_PROJECT_ROOTS', '/mnt/c/Users/dev/projects');
      expect(() => resolveProjectFsPath('/home/dev/projects/ApexTrade')).toThrow(/HARNESS_EXTRA_PROJECT_ROOTS/);
    });
  });
});
