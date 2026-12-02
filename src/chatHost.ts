import { randomBytes } from 'node:crypto';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { searchFiles } from './fileIndex';
import { isInside, type ProjectStore } from './projects';
import type { SessionManager } from './sessionManager';
import type { AppState, Attachment, EditorContext, HostMessage, WebviewMessage } from './shared';

const ALLOWED_COMMANDS = new Set([
  'droid.createCollection',
  'droid.addProject',
  'droid.addWorkspaceFolders',
  'droid.renameCollection',
  'droid.deleteCollection',
  'droid.removeProject',
  'droid.setApiKey',
  'droid.showLogs',
  'droid.openInEditor',
]);

interface Surface {
  webview: vscode.Webview;
  visible: () => boolean;
}

export class ChatHost implements vscode.WebviewPanelSerializer, vscode.Disposable {
  static readonly panelType = 'droid.chatPanel';

  private readonly surfaces = new Set<Surface>();
  private readonly disposables: vscode.Disposable[] = [];
  private panel: vscode.WebviewPanel | undefined;
  private contextTimer: NodeJS.Timeout | undefined;
  private lastEditor: vscode.TextEditor | undefined;

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly manager: SessionManager,
    private readonly projects: ProjectStore,
  ) {
    this.manager.isSessionVisible = (id) => this.manager.activeSessionId === id && [...this.surfaces].some((s) => s.visible());
    this.lastEditor = vscode.window.activeTextEditor;
    this.disposables.push(
      this.manager.onDidChangeSession((session) => this.post({ type: 'session', session })),
      this.manager.onDidRemoveSession((id) => this.post({ type: 'sessionRemoved', id })),
      this.manager.onDidChangeItems(({ sessionId, items }) => this.post({ type: 'items', sessionId, items })),
      this.manager.onDidChangeActive(() => void this.syncActive()),
      this.manager.onDidChangeModels(() => this.postState()),
      this.projects.onDidChange(() => {
        this.alignSession();
        this.postState();
      }),
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration('droid')) this.postState();
      }),
      vscode.window.onDidChangeActiveTextEditor((editor) => {
        if (editor && editor.document.uri.scheme === 'file') this.lastEditor = editor;
        this.scheduleContext();
      }),
      vscode.window.onDidChangeTextEditorSelection(() => this.scheduleContext()),
    );
  }

  dispose(): void {
    this.disposables.forEach((d) => d.dispose());
  }

  // ----- surfaces -----

  async deserializeWebviewPanel(panel: vscode.WebviewPanel): Promise<void> {
    if (this.panel) {
      // Only one chat panel; a restored duplicate would fight over the same sessions.
      panel.dispose();
      return;
    }
    this.setupPanel(panel);
  }

  /** The chat lives in a single editor-area panel, next to the collections tree in the sidebar. */
  openInEditor(preserveFocus = false): void {
    if (this.panel) {
      this.panel.reveal(undefined, preserveFocus);
      return;
    }
    const panel = vscode.window.createWebviewPanel(ChatHost.panelType, 'Droid', { viewColumn: vscode.ViewColumn.Active, preserveFocus }, {
      enableScripts: true,
      retainContextWhenHidden: true,
      localResourceRoots: [this.extensionUri],
    });
    this.setupPanel(panel);
  }

  private setupPanel(panel: vscode.WebviewPanel): void {
    this.panel = panel;
    panel.iconPath = vscode.Uri.joinPath(this.extensionUri, 'media', 'icon.png');
    const surface = this.attach(panel.webview, () => panel.visible);
    panel.onDidChangeViewState(() => {
      if (panel.visible) this.manager.active?.markRead();
    });
    panel.onDidDispose(() => {
      this.surfaces.delete(surface);
      if (this.panel === panel) this.panel = undefined;
    });
  }

  async openSession(id: string): Promise<void> {
    const session = this.manager.get(id);
    if (!session) return;
    const owner = this.projects.list().find((c) => this.manager.belongs(session, c));
    if (owner && owner.id !== this.projects.activeCollectionId) await this.projects.setActive(owner.id);
    this.manager.open(id);
    await this.focus();
  }

  async newSessionIn(collectionId: string): Promise<void> {
    if (collectionId !== this.projects.activeCollectionId) await this.projects.setActive(collectionId);
    await this.focus();
    await this.newSession();
  }

  async renameSession(id: string): Promise<void> {
    const session = this.manager.get(id);
    if (!session) return;
    const title = await vscode.window.showInputBox({ prompt: 'Session title', value: session.record.title });
    if (title?.trim()) session.rename(title.trim());
  }

  async deleteSession(id: string): Promise<void> {
    const session = this.manager.get(id);
    const ok = await vscode.window.showWarningMessage('Delete session "' + (session?.record.title ?? '') + '" from this view?', { modal: true }, 'Delete');
    if (ok === 'Delete') {
      await this.manager.delete(id);
      this.post({ type: 'history', entries: await this.manager.history(false) });
    }
  }

  async closeSession(id: string): Promise<void> {
    await this.manager.close(id);
  }

  async focus(): Promise<void> {
    this.openInEditor();
    this.post({ type: 'focusComposer' });
  }

  private attach(webview: vscode.Webview, visible: () => boolean): Surface {
    webview.options = { enableScripts: true, localResourceRoots: [this.extensionUri] };
    webview.html = this.html(webview);
    const surface: Surface = { webview, visible };
    this.surfaces.add(surface);
    webview.onDidReceiveMessage((msg: WebviewMessage) => void this.onMessage(webview, msg));
    return surface;
  }

  private html(webview: vscode.Webview): string {
    const nonce = randomBytes(16).toString('base64');
    const uri = (...p: string[]) => webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, ...p));
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${webview.cspSource} data: blob:; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}'; font-src ${webview.cspSource};">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link href="${uri('media', 'main.css')}" rel="stylesheet">
<title>Droid</title>
</head>
<body>
<div id="app"></div>
<script nonce="${nonce}" src="${uri('dist', 'webview.js')}"></script>
</body>
</html>`;
  }

  // ----- outbound -----

  private post(message: HostMessage, only?: vscode.Webview): void {
    for (const s of this.surfaces) {
      if (!only || s.webview === only) void s.webview.postMessage(message);
    }
  }

  buildState(): AppState {
    const cfg = vscode.workspace.getConfiguration('droid');
    return {
      collections: this.projects.list(),
      activeCollectionId: this.projects.activeCollectionId,
      sessions: this.manager.list(),
      activeSessionId: this.manager.activeSessionId,
      models: this.manager.getModels(),
      droidError: this.manager.droidError,
      defaults: this.manager.defaults(),
      includeEditorContext: cfg.get<boolean>('includeEditorContext', false),
      showThinking: cfg.get<boolean>('showThinking', true),
      language: vscode.env.language,
    };
  }

  postState(only?: vscode.Webview): void {
    this.post({ type: 'state', state: this.buildState() }, only);
  }

  /** Keep the active session inside the active collection. */
  private alignSession(): void {
    const current = this.manager.active;
    const collection = this.projects.activeCollection;
    if (current && !this.manager.belongs(current, collection)) this.manager.setActive(this.manager.latestIn(collection)?.id);
  }

  private async syncActive(only?: vscode.Webview): Promise<void> {
    const session = this.manager.active;
    if (session) {
      const collection = this.projects.activeCollection;
      if (!this.manager.belongs(session, collection)) {
        const owner = this.projects.list().find((c) => this.manager.belongs(session, c));
        if (owner) {
          await this.projects.setActive(owner.id);
          return;
        }
      }
    }
    this.postState(only);
    if (!session) return;
    await session.ensureLoaded();
    this.post({ type: 'transcript', sessionId: session.id, items: session.items }, only);
  }

  private editorContext(): EditorContext | undefined {
    const editor = vscode.window.activeTextEditor ?? this.lastEditor;
    if (!editor || editor.document.uri.scheme !== 'file') return undefined;
    const doc = editor.document;
    const ctx: EditorContext = { path: doc.uri.fsPath, relativePath: vscode.workspace.asRelativePath(doc.uri, false) };
    const sel = editor.selection;
    if (!sel.isEmpty) {
      ctx.selection = {
        startLine: sel.start.line + 1,
        endLine: sel.end.line + 1,
        text: doc.getText(sel).slice(0, 20_000),
      };
    }
    return ctx;
  }

  private scheduleContext(): void {
    if (this.contextTimer) clearTimeout(this.contextTimer);
    this.contextTimer = setTimeout(() => this.post({ type: 'editorContext', context: this.editorContext() }), 150);
  }

  // ----- actions used by commands -----

  async addAttachment(attachment: Attachment): Promise<void> {
    if (!this.manager.active) await this.newSession();
    await this.focus();
    this.post({ type: 'attach', attachment });
  }

  async addSelection(): Promise<void> {
    const editor = vscode.window.activeTextEditor;
    if (!editor || editor.selection.isEmpty) return;
    const sel = editor.selection;
    await this.addAttachment({
      id: Math.random().toString(36).slice(2),
      label: vscode.workspace.asRelativePath(editor.document.uri, false) + ':' + (sel.start.line + 1) + (sel.end.line !== sel.start.line ? '-' + (sel.end.line + 1) : ''),
      path: editor.document.uri.fsPath,
      startLine: sel.start.line + 1,
      endLine: sel.end.line + 1,
      text: editor.document.getText(sel).slice(0, 50_000),
    });
  }

  async addFile(uri: vscode.Uri | undefined): Promise<void> {
    const target = uri ?? vscode.window.activeTextEditor?.document.uri;
    if (!target) return;
    await this.addAttachment({
      id: Math.random().toString(36).slice(2),
      label: vscode.workspace.asRelativePath(target, false),
      path: target.fsPath,
    });
  }

  async newSession(projectId?: string): Promise<void> {
    const collection = this.projects.activeCollection;
    let project = collection.projects.find((p) => p.id === projectId);
    if (!project) {
      if (collection.projects.length === 0) {
        const choice = await vscode.window.showInformationMessage(
          'This collection has no projects yet. Add a folder to start a Droid session.',
          'Add Folder',
        );
        if (choice === 'Add Folder') await vscode.commands.executeCommand('droid.addProject');
        return;
      }
      if (collection.projects.length === 1) {
        project = collection.projects[0];
      } else if (vscode.workspace.getConfiguration('droid').get<boolean>('linkCollectionProjects', true)) {
        project = collection.projects[0];
      } else {
        const active = this.manager.active?.record.cwd;
        const items = collection.projects.map((p) => ({
          label: p.name,
          description: p.path,
          project: p,
          picked: !!active && isInside(active, p.path),
        }));
        const picked = await vscode.window.showQuickPick(items, { placeHolder: 'Choose a project for the new session' });
        if (!picked) return;
        project = picked.project;
      }
    }
    const link = vscode.workspace.getConfiguration('droid').get<boolean>('linkCollectionProjects', true);
    this.manager.create(
      project.path,
      link && collection.projects.length > 1 ? collection.projects.map((p) => ({ name: p.name, path: p.path })) : undefined,
      collection.id,
    );
    this.post({ type: 'focusComposer' });
  }

  // ----- inbound -----

  private async onMessage(origin: vscode.Webview, msg: WebviewMessage): Promise<void> {
    try {
      await this.handle(origin, msg);
    } catch (error) {
      this.manager.log('webview message failed (' + msg.type + '): ' + String(error));
    }
  }

  private async handle(origin: vscode.Webview, msg: WebviewMessage): Promise<void> {
    switch (msg.type) {
      case 'ready':
        void this.manager.loadModels();
        await this.syncActive(origin);
        this.post({ type: 'editorContext', context: this.editorContext() }, origin);
        return;
      case 'send': {
        const session = this.manager.get(msg.sessionId);
        if (!session) return;
        const context = msg.withContext ? this.editorContext() : undefined;
        await session.submit(msg.mode ?? 'steer', msg.text, msg.attachments, msg.images, context);
        return;
      }
      case 'unqueue':
        this.manager.get(msg.sessionId)?.removeQueued(msg.id);
        return;
      case 'stop':
        await this.manager.get(msg.sessionId)?.interrupt();
        return;
      case 'newSession':
        await this.newSession(msg.projectId);
        return;
      case 'openSession':
        this.manager.open(msg.id);
        return;
      case 'closeSession':
        await this.closeSession(msg.id);
        return;
      case 'deleteSession':
        await this.deleteSession(msg.id);
        return;
      case 'renameSession':
        await this.renameSession(msg.id);
        return;
      case 'setSettings':
        if (msg.sessionId) await this.manager.get(msg.sessionId)?.updateSettings(msg.patch);
        else {
          await this.manager.rememberSettings(msg.patch);
          this.postState();
        }
        return;
      case 'permission':
        this.manager.get(msg.sessionId)?.answerPermission(msg.requestId, msg.value);
        return;
      case 'ask':
        this.manager.get(msg.sessionId)?.answerAsk(msg.requestId, msg.answers);
        return;
      case 'openFile': {
        const session = this.manager.active;
        const full = path.isAbsolute(msg.path) ? msg.path : path.join(session?.record.cwd ?? '', msg.path);
        const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(full));
        const line = Math.max(0, (msg.line ?? 1) - 1);
        await vscode.window.showTextDocument(doc, {
          viewColumn: vscode.ViewColumn.One,
          selection: new vscode.Range(line, 0, line, 0),
          preserveFocus: false,
        });
        return;
      }
      case 'searchFiles': {
        const session = this.manager.get(msg.sessionId);
        const files = session ? await searchFiles(session.record.cwd, msg.query) : [];
        this.post({ type: 'files', reqId: msg.reqId, files }, origin);
        return;
      }
      case 'selectCollection': {
        await this.projects.setActive(msg.id);
        const collection = this.projects.activeCollection;
        const existing = this.manager.latestIn(collection);
        if (existing) this.manager.open(existing.id);
        else if (collection.projects.length > 0) await this.newSession();
        else this.manager.setActive(undefined);
        return;
      }
      case 'command':
        if (ALLOWED_COMMANDS.has(msg.id)) await vscode.commands.executeCommand(msg.id);
        return;
      case 'requestHistory':
        this.post({ type: 'history', entries: await this.manager.history(msg.all) }, origin);
        return;
      case 'openHistory': {
        const session = this.manager.openHistory(msg.entry);
        await session.ensureLoaded();
        this.post({ type: 'focusComposer' });
        return;
      }
      case 'compact':
        await this.manager.get(msg.sessionId)?.compact();
        return;
      case 'copy':
        await vscode.env.clipboard.writeText(msg.text);
        return;
      case 'openLink':
        if (/^https?:\/\//i.test(msg.url)) await vscode.env.openExternal(vscode.Uri.parse(msg.url));
        return;
      case 'dropUris':
        for (const raw of msg.uris) {
          try {
            const uri = vscode.Uri.parse(raw);
            if (uri.scheme !== 'file') continue;
            this.post({
              type: 'attach',
              attachment: { id: Math.random().toString(36).slice(2), label: vscode.workspace.asRelativePath(uri, false), path: uri.fsPath },
            }, origin);
          } catch {
            // Ignore malformed URIs from drag and drop.
          }
        }
        return;
    }
  }
}
