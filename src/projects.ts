import * as path from 'node:path';
import * as vscode from 'vscode';
import type { Collection, Project } from './shared';

const WORKSPACE_ID = 'workspace';

interface StoredCollection {
  name: string;
  projects: string[];
}

export function normalizePath(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === 'win32' ? resolved.replace(/\//g, '\\') : resolved;
}

export function samePath(a: string, b: string): boolean {
  const x = normalizePath(a);
  const y = normalizePath(b);
  return process.platform === 'win32' || process.platform === 'darwin' ? x.toLowerCase() === y.toLowerCase() : x === y;
}

export function isInside(child: string, parent: string): boolean {
  const rel = path.relative(normalizePath(parent), normalizePath(child));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

export function toProject(folder: string): Project {
  const p = normalizePath(folder);
  return { id: p, name: path.basename(p) || p, path: p };
}

/**
 * Project collections live in the `droid.collections` user setting so they
 * sync with Settings Sync and can be edited by hand.
 */
export class ProjectStore implements vscode.Disposable {
  private readonly emitter = new vscode.EventEmitter<void>();
  readonly onDidChange = this.emitter.event;
  private readonly disposables: vscode.Disposable[] = [];
  private activeId: string;

  constructor(private readonly memento: vscode.Memento) {
    this.activeId = memento.get<string>('droid.activeCollection', WORKSPACE_ID);
    this.disposables.push(
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration('droid.collections')) this.emitter.fire();
      }),
      vscode.workspace.onDidChangeWorkspaceFolders(() => this.emitter.fire()),
    );
  }

  dispose(): void {
    this.disposables.forEach((d) => d.dispose());
    this.emitter.dispose();
  }

  private readStored(): StoredCollection[] {
    const raw = vscode.workspace.getConfiguration('droid').get<StoredCollection[]>('collections', []);
    return Array.isArray(raw)
      ? raw.filter((c) => c && typeof c.name === 'string' && Array.isArray(c.projects))
      : [];
  }

  private async writeStored(list: StoredCollection[]): Promise<void> {
    await vscode.workspace.getConfiguration('droid').update('collections', list, vscode.ConfigurationTarget.Global);
  }

  list(): Collection[] {
    const result: Collection[] = [];
    const folders = (vscode.workspace.workspaceFolders ?? []).map((f) => toProject(f.uri.fsPath));
    result.push({ id: WORKSPACE_ID, name: vscode.workspace.name ?? 'Workspace', projects: folders, virtual: true });
    for (const c of this.readStored()) {
      result.push({ id: 'c:' + c.name, name: c.name, projects: c.projects.map(toProject) });
    }
    return result;
  }

  get activeCollectionId(): string {
    const all = this.list();
    return all.some((c) => c.id === this.activeId) ? this.activeId : WORKSPACE_ID;
  }

  get activeCollection(): Collection {
    const all = this.list();
    return all.find((c) => c.id === this.activeCollectionId) ?? all[0];
  }

  async setActive(id: string): Promise<void> {
    this.activeId = id;
    await this.memento.update('droid.activeCollection', id);
    this.emitter.fire();
  }

  findProjectForCwd(cwd: string): Project | undefined {
    const all = this.list().flatMap((c) => c.projects);
    return all.filter((p) => isInside(cwd, p.path)).sort((a, b) => b.path.length - a.path.length)[0];
  }

  async create(name: string, projects: string[] = []): Promise<string> {
    const stored = this.readStored();
    let unique = name;
    for (let i = 2; stored.some((c) => c.name === unique) || unique === 'Workspace'; i++) unique = name + ' ' + i;
    stored.push({ name: unique, projects: projects.map(normalizePath) });
    await this.writeStored(stored);
    await this.setActive('c:' + unique);
    return 'c:' + unique;
  }

  async rename(id: string, name: string): Promise<void> {
    const stored = this.readStored();
    const target = stored.find((c) => 'c:' + c.name === id);
    if (!target || stored.some((c) => c !== target && c.name === name)) return;
    target.name = name;
    await this.writeStored(stored);
    if (this.activeId === id) await this.setActive('c:' + name);
  }

  async remove(id: string): Promise<void> {
    await this.writeStored(this.readStored().filter((c) => 'c:' + c.name !== id));
    if (this.activeId === id) await this.setActive(WORKSPACE_ID);
  }

  async addProjects(id: string, folders: string[]): Promise<void> {
    const stored = this.readStored();
    const target = stored.find((c) => 'c:' + c.name === id);
    if (!target) return;
    for (const f of folders.map(normalizePath)) {
      if (!target.projects.some((p) => samePath(p, f))) target.projects.push(f);
    }
    await this.writeStored(stored);
  }

  async removeProject(id: string, folder: string): Promise<void> {
    const stored = this.readStored();
    const target = stored.find((c) => 'c:' + c.name === id);
    if (!target) return;
    target.projects = target.projects.filter((p) => !samePath(p, folder));
    await this.writeStored(stored);
  }
}
