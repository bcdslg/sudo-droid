import { randomUUID } from 'node:crypto';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { listModels, listSessions } from '@factory/droid-sdk/node';
import { ChatSession, type SessionHost, type SessionRecord } from './chatSession';
import { resolveDroidExecutable } from './droidPath';
import { isInside, type ProjectStore } from './projects';
import type { Approval, Collection, HistoryEntry, Item, ModelOption, SessionInfo, SessionSettings } from './shared';

const RECORDS_KEY = 'droid.sessions.v1';
const OPEN_KEY = 'droid.openSessions.v1';
const ACTIVE_KEY = 'droid.activeSession.v1';
const LAST_SETTINGS_KEY = 'droid.lastSettings';
const API_KEY_SECRET = 'droid.apiKey';

export class SessionManager implements SessionHost, vscode.Disposable {
  private readonly sessions = new Map<string, ChatSession>();
  private readonly deleted = new Set<string>();
  private persistTimer: NodeJS.Timeout | undefined;
  private activeId: string | undefined;
  private models: ModelOption[] = [];
  private modelsLoaded: Promise<void> | undefined;
  droidError: string | undefined;

  private readonly infoEmitter = new vscode.EventEmitter<SessionInfo>();
  private readonly removedEmitter = new vscode.EventEmitter<string>();
  private readonly itemsEmitter = new vscode.EventEmitter<{ sessionId: string; items: Item[] }>();
  private readonly activeEmitter = new vscode.EventEmitter<void>();
  private readonly modelsEmitter = new vscode.EventEmitter<void>();
  readonly onDidChangeSession = this.infoEmitter.event;
  readonly onDidRemoveSession = this.removedEmitter.event;
  readonly onDidChangeItems = this.itemsEmitter.event;
  readonly onDidChangeActive = this.activeEmitter.event;
  readonly onDidChangeModels = this.modelsEmitter.event;

  /** Set by the UI layer so notifications can be skipped while the user is watching. */
  isSessionVisible: (id: string) => boolean = () => false;

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly projects: ProjectStore,
    private readonly output: vscode.OutputChannel,
  ) {
    this.load();
  }

  // ----- SessionHost -----

  log(message: string): void {
    this.output.appendLine('[' + new Date().toISOString() + '] ' + message);
  }

  resolveExec(): string | undefined {
    return resolveDroidExecutable(vscode.workspace.getConfiguration('droid').get<string>('executablePath'));
  }

  getApiKey(): Promise<string | undefined> {
    return Promise.resolve(this.context.secrets.get(API_KEY_SECRET));
  }

  projectName(cwd: string): string {
    return this.projects.findProjectForCwd(cwd)?.name ?? (path.basename(cwd) || cwd);
  }

  attention(session: ChatSession, kind: 'approval' | 'question' | 'done' | 'error'): void {
    const watching = vscode.window.state.focused && this.isSessionVisible(session.id);
    if (kind === 'done' && this.activeId === session.id && watching) session.markRead();
    if (watching) return;
    if (kind === 'approval' || kind === 'question') {
      if (!vscode.workspace.getConfiguration('droid').get<boolean>('notifyOnApproval', true)) return;
      const message = (kind === 'approval' ? 'Droid needs approval in "' : 'Droid has a question in "') + session.record.title + '"';
      void vscode.window.showInformationMessage(message, 'Open').then((choice) => {
        if (choice === 'Open') {
          this.open(session.id);
          void vscode.commands.executeCommand('droid.focus');
        }
      });
    }
  }

  changed(session: ChatSession): void {
    this.infoEmitter.fire(session.info());
    if (!session.isRunning) this.enforceLiveLimit();
  }

  items(session: ChatSession, items: Item[]): void {
    this.itemsEmitter.fire({ sessionId: session.id, items });
  }

  transcriptFile(id: string): string {
    return path.join(this.context.globalStorageUri.fsPath, 'transcripts', id + '.json');
  }

  persist(): void {
    if (this.persistTimer) return;
    this.persistTimer = setTimeout(() => {
      this.persistTimer = undefined;
      void this.persistNow();
    }, 300);
  }

  // ----- state -----

  private load(): void {
    const stored = this.context.globalState.get<SessionRecord[]>(RECORDS_KEY, []);
    const openIds = new Set(this.context.workspaceState.get<string[]>(OPEN_KEY, []));
    for (const rec of stored) {
      rec.open = openIds.has(rec.id);
      this.sessions.set(rec.id, new ChatSession(rec, this));
    }
    const active = this.context.workspaceState.get<string>(ACTIVE_KEY);
    this.activeId = active && this.sessions.get(active)?.record.open ? active : [...this.sessions.values()].find((s) => s.record.open)?.id;
  }

  private async persistNow(): Promise<void> {
    // Other windows share globalState: keep their records instead of overwriting them.
    const stored = this.context.globalState.get<SessionRecord[]>(RECORDS_KEY, []);
    const mine = new Map([...this.sessions.values()].map((s) => [s.id, s.record]));
    const merged: SessionRecord[] = [];
    for (const rec of stored) {
      if (this.deleted.has(rec.id)) continue;
      if (!mine.has(rec.id)) merged.push(rec);
    }
    for (const rec of mine.values()) {
      if (!rec.droidSessionId && rec.title === 'New session') continue;
      merged.push({ ...rec, open: false });
    }
    merged.sort((a, b) => b.updatedAt - a.updatedAt);
    await this.context.globalState.update(RECORDS_KEY, merged.slice(0, 500));
    await this.context.workspaceState.update(OPEN_KEY, [...this.sessions.values()].filter((s) => s.record.open).map((s) => s.id));
    await this.context.workspaceState.update(ACTIVE_KEY, this.activeId);
  }

  all(): SessionInfo[] {
    return [...this.sessions.values()].map((s) => s.info());
  }

  belongsInfo(info: SessionInfo, collection: Collection): boolean {
    const session = this.sessions.get(info.id);
    return !!session && this.belongs(session, collection);
  }

  list(): SessionInfo[] {
    return [...this.sessions.values()].filter((s) => s.record.open).map((s) => s.info());
  }

  get(id: string): ChatSession | undefined {
    return this.sessions.get(id);
  }

  get active(): ChatSession | undefined {
    return this.activeId ? this.sessions.get(this.activeId) : undefined;
  }

  get activeSessionId(): string | undefined {
    return this.activeId;
  }

  getModels(): ModelOption[] {
    return this.models;
  }

  private fallbackSettings(): Partial<SessionSettings> | undefined {
    const hasConfigured = (s: ChatSession): boolean =>
      !!(s.record.droidSessionId || s.record.title !== 'New session' || s.record.settings.modelId);
    const current = this.active;
    if (current && hasConfigured(current)) return current.record.settings;
    const latest = [...this.sessions.values()]
      .filter(hasConfigured)
      .sort((a, b) => b.record.updatedAt - a.record.updatedAt)[0];
    return latest?.record.settings ?? current?.record.settings;
  }

  defaults(): SessionSettings {
    const cfg = vscode.workspace.getConfiguration('droid');
    const last = this.context.globalState.get<Partial<SessionSettings>>(LAST_SETTINGS_KEY, {});
    const fallback =
      last.modelId === undefined || last.reasoningEffort === undefined || last.approval === undefined
        ? this.fallbackSettings()
        : undefined;
    const modelId = last.modelId ?? fallback?.modelId ?? cfg.get<string>('defaultModel', '');
    let reasoningEffort = last.reasoningEffort ?? fallback?.reasoningEffort ?? cfg.get<string>('defaultReasoningEffort', '');
    const model = modelId ? this.models.find((m) => m.id === modelId) : undefined;
    if (model) {
      if (model.efforts.length === 0) reasoningEffort = '';
      else if (!reasoningEffort || !model.efforts.includes(reasoningEffort)) reasoningEffort = model.defaultEffort ?? model.efforts[0] ?? '';
    }
    return {
      modelId,
      reasoningEffort,
      approval: last.approval ?? fallback?.approval ?? cfg.get<Approval>('defaultApproval', 'low'),
    };
  }

  /** Remember the last picker choice globally so new sessions start with it. */
  async rememberSettings(patch: Partial<SessionSettings>, current?: SessionSettings): Promise<void> {
    const last = this.context.globalState.get<Partial<SessionSettings>>(LAST_SETTINGS_KEY, {});
    const next: Partial<SessionSettings> = { ...last };
    if (current) {
      if (next.modelId === undefined && current.modelId) next.modelId = current.modelId;
      if (next.reasoningEffort === undefined && current.reasoningEffort) next.reasoningEffort = current.reasoningEffort;
      if (next.approval === undefined) next.approval = current.approval;
    }
    Object.assign(next, patch);
    await this.context.globalState.update(LAST_SETTINGS_KEY, next);
  }

  // ----- models -----

  loadModels(force = false): Promise<void> {
    if (!force && this.modelsLoaded) return this.modelsLoaded;
    this.modelsLoaded = (async () => {
      const execPath = this.resolveExec();
      if (!execPath) {
        this.droidError = 'Droid CLI not found. Install it from https://docs.factory.ai/cli, or set "droid.executablePath".';
        this.modelsEmitter.fire();
        return;
      }
      try {
        const apiKey = await this.getApiKey();
        const list = await listModels({ execPath, ...(apiKey ? { apiKey } : {}) });
        this.droidError = undefined;
        this.log('Loaded ' + list.length + ' models (' + (apiKey ? 'API key from SecretStorage' : process.env.FACTORY_API_KEY ? 'API key from FACTORY_API_KEY' : 'no explicit API key') + ') using ' + execPath);
        this.models = list
          .filter((m: any) => !m.disabled)
          .map((m: any) => ({
            id: m.id,
            name: m.displayName ?? m.id,
            efforts: m.supportedReasoningEfforts ?? [],
            defaultEffort: m.defaultReasoningEffort,
            custom: !!m.isCustom,
          }));
      } catch (error) {
        this.droidError = 'Could not talk to Droid: ' + (error instanceof Error ? error.message : String(error));
        this.log(this.droidError);
      }
      this.modelsEmitter.fire();
    })();
    return this.modelsLoaded;
  }

  // ----- sessions -----

  create(cwd: string, linked?: { name: string; path: string }[], collectionId?: string): ChatSession {
    const record: SessionRecord = {
      id: randomUUID(),
      cwd,
      ...(linked && linked.length > 1 ? { linked } : {}),
      ...(collectionId ? { collectionId } : {}),
      title: 'New session',
      settings: this.defaults(),
      updatedAt: Date.now(),
      open: true,
    };
    const session = new ChatSession(record, this);
    this.sessions.set(record.id, session);
    this.setActive(record.id);
    this.infoEmitter.fire(session.info());
    this.persist();
    return session;
  }

  /** A session belongs to the collection it was started in, or else to any collection that contains its folder. */
  belongs(session: ChatSession, collection: Collection): boolean {
    const id = session.record.collectionId;
    if (id && this.projects.list().some((c) => c.id === id)) return id === collection.id;
    return collection.projects.some((p) => isInside(session.record.cwd, p.path));
  }

  latestIn(collection: Collection): ChatSession | undefined {
    return [...this.sessions.values()]
      .filter((s) => s.record.open && this.belongs(s, collection))
      .sort((a, b) => b.lastActive - a.lastActive)[0];
  }

  setActive(id: string | undefined): void {
    this.activeId = id;
    this.sessions.get(id ?? '')?.markRead();
    this.activeEmitter.fire();
    this.persist();
  }

  open(id: string): void {
    const session = this.sessions.get(id);
    if (!session) return;
    session.record.open = true;
    this.infoEmitter.fire(session.info());
    this.setActive(id);
  }

  async close(id: string): Promise<void> {
    const session = this.sessions.get(id);
    if (!session) return;
    await session.interrupt();
    session.record.open = false;
    await session.saveNow();
    await session.disposeProcess();
    if (!session.record.droidSessionId && session.record.title === 'New session') {
      this.sessions.delete(id);
      this.removedEmitter.fire(id);
    } else {
      this.infoEmitter.fire(session.info());
    }
    if (this.activeId === id) {
      const next = [...this.sessions.values()].filter((s) => s.record.open).sort((a, b) => b.lastActive - a.lastActive)[0];
      this.setActive(next?.id);
    }
    this.persist();
  }

  async delete(id: string): Promise<void> {
    const session = this.sessions.get(id);
    if (!session) return;
    await session.interrupt();
    await session.disposeProcess();
    await session.deleteTranscript();
    this.sessions.delete(id);
    this.deleted.add(id);
    this.removedEmitter.fire(id);
    if (this.activeId === id) this.setActive([...this.sessions.values()].find((s) => s.record.open)?.id);
    this.persist();
  }

  private enforceLiveLimit(): void {
    const max = vscode.workspace.getConfiguration('droid').get<number>('maxLiveSessions', 6);
    const live = [...this.sessions.values()].filter((s) => s.isLive);
    if (live.length <= max) return;
    const evictable = live.filter((s) => !s.isRunning && s.id !== this.activeId).sort((a, b) => a.lastActive - b.lastActive);
    for (const session of evictable.slice(0, live.length - max)) {
      this.log('Releasing idle Droid process for ' + session.id);
      void session.disposeProcess();
    }
  }

  // ----- history -----

  async history(all: boolean): Promise<HistoryEntry[]> {
    const scope = this.projects.activeCollection.projects;
    const inScope = (cwd: string) => all || scope.some((p) => isInside(cwd, p.path));
    const entries = new Map<string, HistoryEntry>();

    for (const s of this.sessions.values()) {
      const r = s.record;
      if (!r.droidSessionId || !inScope(r.cwd)) continue;
      entries.set(r.droidSessionId, {
        id: r.id,
        droidSessionId: r.droidSessionId,
        title: r.title,
        cwd: r.cwd,
        projectName: this.projectName(r.cwd),
        updatedAt: r.updatedAt,
        localId: r.id,
      });
    }

    try {
      const cli = await listSessions({ fetchOutsideCWD: true, limit: 400 });
      for (const m of cli) {
        const cwd = m.cwd;
        if (!cwd || entries.has(m.id) || !inScope(cwd)) continue;
        entries.set(m.id, {
          id: m.id,
          droidSessionId: m.id,
          title: m.title || 'Untitled session',
          cwd,
          projectName: this.projectName(cwd),
          updatedAt: m.modifiedTime instanceof Date ? m.modifiedTime.getTime() : Date.now(),
        });
      }
    } catch (error) {
      this.log('listSessions failed: ' + String(error));
    }

    return [...entries.values()].sort((a, b) => b.updatedAt - a.updatedAt);
  }

  openHistory(entry: HistoryEntry): ChatSession {
    if (entry.localId && this.sessions.has(entry.localId)) {
      this.open(entry.localId);
      return this.sessions.get(entry.localId)!;
    }
    const existing = [...this.sessions.values()].find((s) => s.record.droidSessionId === entry.droidSessionId);
    if (existing) {
      this.open(existing.id);
      return existing;
    }
    const record: SessionRecord = {
      id: randomUUID(),
      droidSessionId: entry.droidSessionId,
      cwd: entry.cwd,
      title: entry.title,
      settings: this.defaults(),
      updatedAt: entry.updatedAt,
      open: true,
    };
    const session = new ChatSession(record, this);
    this.sessions.set(record.id, session);
    session.notice('Resumed a Droid session created outside this view. Earlier messages are kept by Droid but are not shown here.');
    this.setActive(record.id);
    this.infoEmitter.fire(session.info());
    this.persist();
    return session;
  }

  async setApiKey(key: string | undefined): Promise<void> {
    if (key) await this.context.secrets.store(API_KEY_SECRET, key);
    else await this.context.secrets.delete(API_KEY_SECRET);
    await this.loadModels(true);
  }

  async dispose(): Promise<void> {
    if (this.persistTimer) clearTimeout(this.persistTimer);
    await this.persistNow();
    await Promise.allSettled(
      [...this.sessions.values()].map(async (s) => {
        await s.saveNow();
        await s.disposeProcess();
      }),
    );
  }
}
