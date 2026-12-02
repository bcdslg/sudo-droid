import * as vscode from 'vscode';
import type { ProjectStore } from './projects';
import type { Collection, SessionInfo } from './shared';
import type { SessionManager } from './sessionManager';

const MAX_PER_COLLECTION = 40;

type Node = { kind: 'collection'; collection: Collection } | { kind: 'session'; collection: Collection; session: SessionInfo };

function ago(ms: number): string {
  const s = Math.max(1, Math.round((Date.now() - ms) / 1000));
  if (s < 60) return s + 's';
  if (s < 3600) return Math.round(s / 60) + 'm';
  if (s < 86400) return Math.round(s / 3600) + 'h';
  return Math.round(s / 86400) + 'd';
}

export class SessionTree implements vscode.TreeDataProvider<Node>, vscode.Disposable {
  private readonly emitter = new vscode.EventEmitter<Node | undefined>();
  readonly onDidChangeTreeData = this.emitter.event;
  private readonly disposables: vscode.Disposable[] = [];
  private timer: NodeJS.Timeout | undefined;
  private tick: NodeJS.Timeout | undefined;

  constructor(
    private readonly manager: SessionManager,
    private readonly projects: ProjectStore,
  ) {
    const refresh = (): void => this.refresh();
    this.disposables.push(
      manager.onDidChangeSession(refresh),
      manager.onDidRemoveSession(refresh),
      manager.onDidChangeActive(refresh),
      projects.onDidChange(refresh),
    );
    // Relative times in the descriptions go stale otherwise.
    this.tick = setInterval(refresh, 60_000);
  }

  refresh(): void {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.emitter.fire(undefined);
    }, 80);
  }

  /** Tree node for a session, used to keep the tree selection in sync with the chat. */
  nodeFor(id: string): Node | undefined {
    const session = this.manager.get(id);
    if (!session) return undefined;
    const collection = this.projects.list().find((c) => this.manager.belongs(session, c));
    return collection ? { kind: 'session', collection, session: session.info() } : undefined;
  }

  getParent(node: Node): Node | undefined {
    return node.kind === 'session' ? { kind: 'collection', collection: node.collection } : undefined;
  }

  getChildren(node?: Node): Node[] {
    if (!node) return this.projects.list().map((collection) => ({ kind: 'collection', collection }));
    if (node.kind === 'session') return [];
    return this.manager
      .all()
      .filter((s) => this.manager.belongsInfo(s, node.collection))
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, MAX_PER_COLLECTION)
      .map((session) => ({ kind: 'session', collection: node.collection, session }));
  }

  getTreeItem(node: Node): vscode.TreeItem {
    if (node.kind === 'collection') {
      const c = node.collection;
      const active = c.id === this.projects.activeCollectionId;
      const item = new vscode.TreeItem(c.virtual ? vscode.workspace.name ?? c.name : c.name, vscode.TreeItemCollapsibleState.Expanded);
      item.id = 'collection:' + c.id;
      item.iconPath = new vscode.ThemeIcon(active ? 'folder-opened' : 'folder');
      item.description = c.projects.length + (c.projects.length === 1 ? ' project' : ' projects');
      item.contextValue = c.virtual ? 'collection.virtual' : 'collection';
      const tip = new vscode.MarkdownString();
      tip.appendMarkdown('**' + c.name + '**\n\n');
      if (c.projects.length === 0) tip.appendText('No projects yet.');
      for (const p of c.projects) tip.appendMarkdown('- ' + p.name + ' `' + p.path + '`\n');
      item.tooltip = tip;
      return item;
    }
    const s = node.session;
    const item = new vscode.TreeItem(s.title || 'New session', vscode.TreeItemCollapsibleState.None);
    item.id = 'session:' + s.id;
    const icons: Record<string, vscode.ThemeIcon> = {
      running: new vscode.ThemeIcon('sync~spin', new vscode.ThemeColor('charts.blue')),
      waiting: new vscode.ThemeIcon('bell', new vscode.ThemeColor('charts.yellow')),
      error: new vscode.ThemeIcon('error', new vscode.ThemeColor('charts.red')),
    };
    item.iconPath =
      icons[s.status] ??
      (s.unread && s.id !== this.manager.activeSessionId
        ? new vscode.ThemeIcon('circle-filled', new vscode.ThemeColor('charts.blue'))
        : new vscode.ThemeIcon(s.open ? 'comment' : 'history'));
    const extra = s.linkedProjects ? ' +' + (s.linkedProjects - 1) : '';
    item.description = s.projectName + extra + ' · ' + ago(s.updatedAt);
    const tip = new vscode.MarkdownString();
    tip.appendMarkdown('**' + s.title + '**\n\n`' + s.cwd + '`');
    if (s.linkedProjects) tip.appendMarkdown('\n\n' + s.linkedProjects + ' projects linked');
    item.tooltip = tip;
    item.contextValue = s.open ? 'session.open' : 'session';
    item.command = { command: 'droid.openSession', title: 'Open', arguments: [s.id] };
    return item;
  }

  dispose(): void {
    if (this.timer) clearTimeout(this.timer);
    if (this.tick) clearInterval(this.tick);
    for (const d of this.disposables) d.dispose();
    this.emitter.dispose();
  }
}
