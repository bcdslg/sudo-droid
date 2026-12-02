import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const isWin = process.platform === 'win32';

function isFile(p: string): boolean {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

/**
 * npm installs `droid` as a `.cmd` shim on Windows, which cannot be spawned
 * without a shell. The shim sits next to a package that ships the real binary.
 */
function resolveWindowsShim(shim: string): string | undefined {
  const base = path.join(path.dirname(shim), 'node_modules', 'droid', 'node_modules', '@factory');
  const arch = process.arch === 'arm64' ? ['cli-win32-arm64'] : ['cli-win32-x64', 'cli-win32-x64-baseline'];
  for (const dir of arch) {
    const exe = path.join(base, dir, 'bin', 'droid.exe');
    if (isFile(exe)) return exe;
  }
  return undefined;
}

function fromCandidate(candidate: string): string | undefined {
  if (!isFile(candidate)) return undefined;
  const ext = path.extname(candidate).toLowerCase();
  if (isWin && (ext === '.cmd' || ext === '.bat' || ext === '')) {
    return ext === '' ? undefined : resolveWindowsShim(candidate);
  }
  return candidate;
}

export function resolveDroidExecutable(configured: string | undefined): string | undefined {
  const explicit = configured?.trim();
  if (explicit) {
    return fromCandidate(explicit) ?? (isFile(explicit) ? explicit : undefined);
  }

  const names = isWin ? ['droid.exe', 'droid.cmd'] : ['droid'];
  for (const dir of (process.env.PATH ?? '').split(path.delimiter).filter(Boolean)) {
    for (const name of names) {
      const found = fromCandidate(path.join(dir, name));
      if (found) return found;
    }
  }

  const home = os.homedir();
  const fallbacks = isWin
    ? [path.join(home, '.local', 'bin', 'droid.exe'), path.join(home, 'bin', 'droid.exe')]
    : [
        path.join(home, '.local', 'bin', 'droid'),
        path.join(home, 'bin', 'droid'),
        '/usr/local/bin/droid',
        '/opt/homebrew/bin/droid',
      ];
  for (const candidate of fallbacks) {
    if (isFile(candidate)) return candidate;
  }
  return undefined;
}
