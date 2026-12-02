import * as path from 'node:path';
import type { ChangedFile, FileEdit, Item } from './shared';

const MAX_FILES = 200;
const MAX_TEXT = 20_000;

function clip(text: string): string {
  return text.length > MAX_TEXT ? text.slice(0, MAX_TEXT) + '\n… (truncated)' : text;
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function countLines(text: string): number {
  return text === '' ? 0 : text.split('\n').length;
}

/** Adds/removes of a single Edit, ignoring lines that did not change. */
function editDelta(oldText: string, newText: string): { added: number; removed: number } {
  const a = oldText === '' ? [] : oldText.split('\n');
  const b = newText === '' ? [] : newText.split('\n');
  const count = new Map<string, number>();
  for (const line of a) count.set(line, (count.get(line) ?? 0) + 1);
  let common = 0;
  for (const line of b) {
    const left = count.get(line) ?? 0;
    if (left > 0) {
      count.set(line, left - 1);
      common++;
    }
  }
  return { added: b.length - common, removed: a.length - common };
}

interface PatchFile {
  path: string;
  status: ChangedFile['status'];
  patch: string;
  added: number;
  removed: number;
}

function parsePatch(patch: string): PatchFile[] {
  const files: PatchFile[] = [];
  let current: PatchFile | undefined;
  for (const line of patch.split('\n')) {
    const head = /^\*\*\* (Update|Add|Delete) File:\s*(.+?)\s*$/.exec(line);
    if (head) {
      current = { path: head[2], status: head[1] === 'Add' ? 'created' : head[1] === 'Delete' ? 'deleted' : 'modified', patch: '', added: 0, removed: 0 };
      files.push(current);
      continue;
    }
    if (!current || line.startsWith('*** ')) continue;
    current.patch += line + '\n';
    if (line.startsWith('+')) current.added++;
    else if (line.startsWith('-')) current.removed++;
  }
  return files;
}

function display(file: string, cwd: string, projects: { name: string; path: string }[]): string {
  const norm = (p: string): string => path.normalize(p).toLowerCase();
  const inside = (root: string): boolean => {
    const rel = path.relative(root, file);
    return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
  };
  if (inside(cwd)) return path.relative(cwd, file).replace(/\\/g, '/');
  const other = projects.find((p) => norm(p.path) !== norm(cwd) && inside(p.path));
  if (other) return other.name + '/' + path.relative(other.path, file).replace(/\\/g, '/');
  return file.replace(/\\/g, '/');
}

/** Files changed by the tool calls of the latest turn (everything after the last user message). */
export function collectChanges(items: Item[], cwd: string, projects: { name: string; path: string }[] = []): ChangedFile[] {
  let start = 0;
  for (let i = items.length - 1; i >= 0; i--) {
    if (items[i].kind === 'user') {
      start = i + 1;
      break;
    }
  }
  const files = new Map<string, ChangedFile>();
  const touch = (file: string, status: ChangedFile['status']): ChangedFile => {
    const abs = path.isAbsolute(file) ? file : path.join(cwd, file);
    const key = path.normalize(abs).toLowerCase();
    let entry = files.get(key);
    if (!entry) {
      entry = { path: abs, rel: display(abs, cwd, projects), status, added: 0, removed: 0, edits: [] };
      files.set(key, entry);
    } else if (status === 'deleted') entry.status = 'deleted';
    return entry;
  };

  for (const item of items.slice(start)) {
    if (item.kind !== 'tool' || item.status !== 'done' || !item.input || typeof item.input !== 'object') continue;
    const input = item.input as Record<string, unknown>;
    if (item.name === 'Create') {
      const file = str(input.file_path);
      if (!file) continue;
      const content = str(input.content);
      const entry = touch(file, 'created');
      entry.added += countLines(content);
      entry.edits.push({ content: clip(content) });
    } else if (item.name === 'Edit') {
      const file = str(input.file_path);
      if (!file) continue;
      const oldText = str(input.old_str);
      const newText = str(input.new_str);
      const delta = editDelta(oldText, newText);
      const entry = touch(file, 'modified');
      entry.added += delta.added;
      entry.removed += delta.removed;
      entry.edits.push({ oldText: clip(oldText), newText: clip(newText) });
    } else if (item.name === 'ApplyPatch') {
      for (const part of parsePatch(str(input.input))) {
        const entry = touch(part.path, part.status);
        entry.added += part.added;
        entry.removed += part.removed;
        const edit: FileEdit = { patch: clip(part.patch) };
        entry.edits.push(edit);
      }
    }
  }
  return [...files.values()].slice(0, MAX_FILES);
}
