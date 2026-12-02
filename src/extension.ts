import * as vscode from 'vscode';
import { ChatHost } from './chatHost';
import { registerCollectionCommands } from './collectionCommands';
import { ProjectStore } from './projects';
import { SessionManager } from './sessionManager';
import { SessionTree } from './sessionTree';

let manager: SessionManager | undefined;

export function activate(context: vscode.ExtensionContext): void {
  const output = vscode.window.createOutputChannel('Droid');
  const projects = new ProjectStore(context.globalState);
  manager = new SessionManager(context, projects, output);
  const host = new ChatHost(context.extensionUri, manager, projects);
  let chatShown = false;
  const tree = new SessionTree(manager, projects);
  const treeView = vscode.window.createTreeView('droid.sessionsView', { treeDataProvider: tree, showCollapseAll: false });
  const revealActive = (): void => {
    const id = manager?.activeSessionId;
    const node = id ? tree.nodeFor(id) : undefined;
    if (node && treeView.visible) void Promise.resolve(treeView.reveal(node, { select: true, focus: false })).catch(() => undefined);
  };
  const collectionId = (arg: unknown): string | undefined => {
    const node = arg as { kind?: string; collection?: { id: string } } | undefined;
    return node?.collection?.id;
  };
  const sessionId = (arg: unknown): string | undefined => {
    const node = arg as { kind?: string; session?: { id: string } } | undefined;
    return node?.session?.id;
  };
  const inCollection = async (arg: unknown, command: string): Promise<void> => {
    const id = collectionId(arg);
    if (id) await projects.setActive(id);
    await vscode.commands.executeCommand(command);
  };

  context.subscriptions.push(
    output,
    projects,
    host,
    tree,
    treeView,
    manager.onDidChangeActive(revealActive),
    treeView.onDidChangeVisibility((e) => {
      revealActive();
      // Opening the sidebar brings up the chat next to it, once per window.
      if (e.visible && !chatShown) {
        chatShown = true;
        host.openInEditor(true);
      }
    }),
    vscode.commands.registerCommand('droid.openSession', (id: string) => host.openSession(id)),
    vscode.commands.registerCommand('droid.tree.newSession', (arg: unknown) => {
      const id = collectionId(arg);
      return id ? host.newSessionIn(id) : vscode.commands.executeCommand('droid.newSession');
    }),
    vscode.commands.registerCommand('droid.tree.addProject', (arg: unknown) => inCollection(arg, 'droid.addProject')),
    vscode.commands.registerCommand('droid.tree.removeProject', (arg: unknown) => inCollection(arg, 'droid.removeProject')),
    vscode.commands.registerCommand('droid.tree.renameCollection', (arg: unknown) => inCollection(arg, 'droid.renameCollection')),
    vscode.commands.registerCommand('droid.tree.deleteCollection', (arg: unknown) => inCollection(arg, 'droid.deleteCollection')),
    vscode.commands.registerCommand('droid.tree.renameSession', (arg: unknown) => { const id = sessionId(arg); return id ? host.renameSession(id) : undefined; }),
    vscode.commands.registerCommand('droid.tree.closeSession', (arg: unknown) => { const id = sessionId(arg); return id ? host.closeSession(id) : undefined; }),
    vscode.commands.registerCommand('droid.tree.deleteSession', (arg: unknown) => { const id = sessionId(arg); return id ? host.deleteSession(id) : undefined; }),
    vscode.window.registerWebviewPanelSerializer(ChatHost.panelType, host),
    ...registerCollectionCommands(projects),
    vscode.commands.registerCommand('droid.focus', () => host.focus()),
    vscode.commands.registerCommand('droid.newSession', async () => {
      await host.focus();
      await host.newSession();
    }),
    vscode.commands.registerCommand('droid.openInEditor', () => host.openInEditor()),
    vscode.commands.registerCommand('droid.addSelection', () => host.addSelection()),
    vscode.commands.registerCommand('droid.addFile', (uri?: vscode.Uri) => host.addFile(uri)),
    vscode.commands.registerCommand('droid.showLogs', () => output.show()),
    vscode.commands.registerCommand('droid.setApiKey', async () => {
      const key = await vscode.window.showInputBox({
        prompt: 'Factory API key (stored in VS Code Secret Storage)',
        password: true,
        ignoreFocusOut: true,
      });
      if (key?.trim()) {
        await manager?.setApiKey(key.trim());
        void vscode.window.showInformationMessage('Droid API key saved.');
      }
    }),
    vscode.commands.registerCommand('droid.clearApiKey', async () => {
      await manager?.setApiKey(undefined);
      void vscode.window.showInformationMessage('Droid API key removed. The CLI login will be used.');
    }),
  );
}

export async function deactivate(): Promise<void> {
  await manager?.dispose();
}
