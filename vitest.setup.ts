import { mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// The suites drive real git in temp folders: keep them independent of the developer's machine. A global
// git ignore (for example one that hides .claude/) breaks fixture commits, and macOS's /var -> /private/var
// symlink makes git's real paths differ from the ones the tests build.
process.env.TMPDIR = realpathSync(tmpdir());
process.env.GIT_CONFIG_GLOBAL = '/dev/null';
process.env.GIT_CONFIG_NOSYSTEM = '1';
process.env.XDG_CONFIG_HOME = mkdtempSync(join(process.env.TMPDIR, 'harness-os-xdg-'));
