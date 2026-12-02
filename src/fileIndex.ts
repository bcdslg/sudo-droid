import * as fs from 'node:fs/promises';
import * as path from 'node:path';

const IGNORED = new Set(['node_modules', '.git', 'dist', 'build', 'out', '.next', 'target', '.venv', 'venv', '__pycache__', '.idea', '.vscode-test', 'coverage', '.gradle', 'Pods']);
const MAX_FILES = 30_000;
const TTL_MS = 30_000;

interface Index {
  files: string[];
  at: number;
}

const cache = new Map<string, Promise<Index>>();

async function walk(root: string): Promise<string[]> {
  const files: string[] = [];
  const queue = [''];
  while (queue.length && files.length < MAX_FILES) {
    const rel = queue.shift()!;
    let entries;
    try {
      entries = await fs.readdir(path.join(root, rel), { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.') && entry.name !== '.github') continue;
      const next = rel ? rel + '/' + entry.name : entry.name;
      if (entry.isDirectory()) {
        if (!IGNORED.has(entry.name)) queue.push(next);
      } else if (entry.isFile()) {
        files.push(next);
      }
    }
  }
  return files;
}

async function getIndex(root: string): Promise<string[]> {
  const hit = cache.get(root);
  if (hit) {
    const index = await hit;
    if (Date.now() - index.at < TTL_MS) return index.files;
  }
  const fresh = walk(root).then((files) => ({ files, at: Date.now() }));
  cache.set(root, fresh);
  return (await fresh).files;
}

function score(file: string, query: string): number {
  const lower = file.toLowerCase();
  const base = lower.slice(lower.lastIndexOf('/') + 1);
  if (base === query) return 0;
  if (base.startsWith(query)) return 1;
  if (base.includes(query)) return 2;
  if (lower.includes(query)) return 3;
  let i = 0;
  for (const ch of lower) {
    if (ch === query[i]) i++;
    if (i === query.length) return 4 + lower.length / 1000;
  }
  return -1;
}

export async function searchFiles(root: string, query: string, limit = 30): Promise<{ path: string; relative: string }[]> {
  const files = await getIndex(root);
  const q = query.trim().toLowerCase().replace(/\\/g, '/');
  const ranked = q
    ? files
        .map((f) => ({ f, s: score(f, q) }))
        .filter((x) => x.s >= 0)
        .sort((a, b) => a.s - b.s || a.f.length - b.f.length)
        .map((x) => x.f)
    : files.slice().sort((a, b) => a.length - b.length);
  return ranked.slice(0, limit).map((relative) => ({ relative, path: path.join(root, relative) }));
}
