import * as vscode from 'vscode';
import type { ProjectStore } from './projects';

const CREATE = '$(add) Create new collection…';

async function askName(placeHolder: string, value?: string): Promise<string | undefined> {
  const name = await vscode.window.showInputBox({
    prompt: 'Collection name',
    placeHolder,
    value,
    validateInput: (v) => (v.trim() ? undefined : 'Enter a name'),
  });
  return name?.trim();
}

/** Resolves the editable collection a command should act on, creating one when needed. */
async function targetCollection(store: ProjectStore, create: boolean): Promise<string | undefined> {
  const active = store.activeCollection;
  if (!active.virtual) return active.id;
  const editable = store.list().filter((c) => !c.virtual);
  const items: (vscode.QuickPickItem & { id?: string })[] = editable.map((c) => ({ label: c.name, description: c.projects.length + ' projects', id: c.id }));
  if (create) items.push({ label: CREATE });
  if (items.length === 0) return undefined;
  const picked = await vscode.window.showQuickPick(items, { placeHolder: 'Choose a project collection' });
  if (!picked) return undefined;
  if (picked.label === CREATE) {
    const name = await askName('e.g. Frontend + API');
    return name ? store.create(name) : undefined;
  }
  return picked.id;
}

export function registerCollectionCommands(store: ProjectStore): vscode.Disposable[] {
  return [
    vscode.commands.registerCommand('droid.selectCollection', async () => {
      const active = store.activeCollectionId;
      const items: (vscode.QuickPickItem & { id?: string })[] = store.list().map((c) => ({
        label: (c.id === active ? '$(check) ' : '') + c.name,
        description: c.virtual ? 'Open workspace' : undefined,
        detail: c.projects.length ? c.projects.map((p) => p.name).join(', ') : 'No projects yet',
        id: c.id,
      }));
      items.push({ label: '', kind: vscode.QuickPickItemKind.Separator }, { label: CREATE });
      const picked = await vscode.window.showQuickPick(items, { placeHolder: 'Switch project collection' });
      if (!picked) return;
      if (picked.label === CREATE) await vscode.commands.executeCommand('droid.createCollection');
      else if (picked.id) await store.setActive(picked.id);
    }),

    vscode.commands.registerCommand('droid.createCollection', async () => {
      const name = await askName('e.g. Frontend + API');
      if (!name) return;
      await store.create(name);
      await vscode.commands.executeCommand('droid.addProject');
    }),

    vscode.commands.registerCommand('droid.renameCollection', async () => {
      const id = await targetCollection(store, false);
      const current = store.list().find((c) => c.id === id);
      if (!id || !current) return;
      const name = await askName(current.name, current.name);
      if (name) await store.rename(id, name);
    }),

    vscode.commands.registerCommand('droid.deleteCollection', async () => {
      const id = await targetCollection(store, false);
      const current = store.list().find((c) => c.id === id);
      if (!id || !current) return;
      const ok = await vscode.window.showWarningMessage('Delete collection "' + current.name + '"? Projects and sessions on disk are not touched.', { modal: true }, 'Delete');
      if (ok === 'Delete') await store.remove(id);
    }),

    vscode.commands.registerCommand('droid.addProject', async () => {
      const id = await targetCollection(store, true);
      if (!id) return;
      const folders = await vscode.window.showOpenDialog({ canSelectFolders: true, canSelectFiles: false, canSelectMany: true, openLabel: 'Add to collection' });
      if (folders?.length) await store.addProjects(id, folders.map((f) => f.fsPath));
    }),

    vscode.commands.registerCommand('droid.addWorkspaceFolders', async () => {
      const folders = (vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath);
      if (!folders.length) {
        void vscode.window.showInformationMessage('Open a folder first.');
        return;
      }
      const id = await targetCollection(store, true);
      if (id) await store.addProjects(id, folders);
    }),

    vscode.commands.registerCommand('droid.removeProject', async () => {
      const id = await targetCollection(store, false);
      const current = store.list().find((c) => c.id === id);
      if (!id || !current) return;
      const picked = await vscode.window.showQuickPick(
        current.projects.map((p) => ({ label: p.name, description: p.path, path: p.path })),
        { placeHolder: 'Remove a project from "' + current.name + '"', canPickMany: true },
      );
      for (const p of picked ?? []) await store.removeProject(id, p.path);
    }),
  ];
}
