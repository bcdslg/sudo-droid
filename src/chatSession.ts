import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import {
  AutonomyLevel,
  DroidInteractionMode,
  DroidMessageType,
  ToolConfirmationOutcome,
  createSession,
  resumeSession,
  type DroidSession,
} from '@factory/droid-sdk/node';
import { collectChanges } from './changes';
import type {
  Approval,
  Attachment,
  EditorContext,
  ImageInput,
  Item,
  PermissionBlock,
  SessionInfo,
  SessionSettings,
  SessionStatus,
} from './shared';

export interface SessionRecord {
  id: string;
  droidSessionId?: string;
  cwd: string;
  title: string;
  settings: SessionSettings;
  updatedAt: number;
  open: boolean;
  /** Every project of the collection the session was started from, when it spans several. */
  linked?: { name: string; path: string }[];
  collectionId?: string;
}

export interface SessionHost {
  log(message: string): void;
  resolveExec(): string | undefined;
  getApiKey(): Promise<string | undefined>;
  projectName(cwd: string): string;
  attention(session: ChatSession, kind: 'approval' | 'question' | 'done' | 'error'): void;
  changed(session: ChatSession): void;
  items(session: ChatSession, items: Item[]): void;
  persist(): void;
  rememberSettings(patch: Partial<SessionSettings>, current?: SessionSettings): Promise<void> | void;
  transcriptFile(id: string): string;
}

const MAX_OUTPUT = 20_000;

function linkedPrompt(cwd: string, projects: { name: string; path: string }[]): string {
  const lines = projects.map((p) => '- ' + p.name + ': ' + p.path + (p.path === cwd ? '  (primary working directory)' : ''));
  return [
    'This session works on a collection of related projects at once. All of them are in scope:',
    ...lines,
    '',
    'Read, search and edit files in any of these projects using absolute paths, and when running a command in another project set its working directory explicitly.',
    'When a task spans projects (for example an API change that affects its clients), inspect every affected project, keep the changes consistent, and summarize what changed per project.',
  ].join('\n');
}
const MAX_ITEMS = 2000;

function clip(text: string, max = MAX_OUTPUT): string {
  return text.length > max ? text.slice(0, max) + '\n… (truncated)' : text;
}

function contentToText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((c) => (c && typeof c === 'object' && 'text' in c ? String((c as { text: unknown }).text) : JSON.stringify(c)))
      .join('\n');
  }
  return content == null ? '' : JSON.stringify(content);
}

export function approvalToSdk(approval: Approval): { interactionMode: DroidInteractionMode; autonomyLevel: AutonomyLevel } {
  switch (approval) {
    case 'plan':
      return { interactionMode: DroidInteractionMode.Spec, autonomyLevel: AutonomyLevel.Off };
    case 'ask':
      return { interactionMode: DroidInteractionMode.Auto, autonomyLevel: AutonomyLevel.Off };
    case 'medium':
      return { interactionMode: DroidInteractionMode.Auto, autonomyLevel: AutonomyLevel.Medium };
    case 'high':
      return { interactionMode: DroidInteractionMode.Auto, autonomyLevel: AutonomyLevel.High };
    default:
      return { interactionMode: DroidInteractionMode.Auto, autonomyLevel: AutonomyLevel.Low };
  }
}

function describePermission(req: any): PermissionBlock[] {
  const blocks: PermissionBlock[] = [];
  const push = (d: any, fallbackName?: string, fallbackInput?: unknown) => {
    switch (d?.type) {
      case 'exec':
        blocks.push({ kind: 'exec', command: d.fullCommand ?? d.command ?? '', impact: d.impactLevel, reason: d.riskLevelReason });
        break;
      case 'create':
        blocks.push({ kind: 'create', path: d.filePath, content: d.content ?? '' });
        break;
      case 'edit':
        blocks.push({ kind: 'edit', path: d.filePath, oldText: d.oldContent, newText: d.newContent });
        break;
      case 'apply_patch':
        blocks.push({ kind: 'edit', path: d.filePath, patch: d.patchContent });
        break;
      case 'exit_spec_mode':
        blocks.push({ kind: 'markdown', title: d.title, text: d.plan ?? '' });
        break;
      case 'mcp_tool':
        blocks.push({ kind: 'text', text: 'MCP: ' + [d.serverName, d.actualToolName ?? d.toolName].filter(Boolean).join(' / ') + (d.impactLevel ? ' (' + d.impactLevel + ')' : '') });
        break;
      case 'sandbox_violation':
        blocks.push({ kind: 'text', text: (d.reason ?? 'Sandbox violation') + (d.target ? ': ' + d.target : '') });
        break;
      case 'script':
        for (const call of d.calls ?? []) {
          if (call.confirmation) push(call.confirmation, call.toolName, call.toolInput);
          else blocks.push({ kind: 'text', text: call.toolName + ' ' + clip(JSON.stringify(call.toolInput ?? {}), 400) });
        }
        break;
      default:
        blocks.push({ kind: 'text', text: (fallbackName ?? d?.type ?? 'Action') + ' ' + clip(JSON.stringify(fallbackInput ?? d ?? {}), 1500) });
    }
  };
  for (const use of req.toolUses ?? []) push(use.details, use.toolUse?.name, use.toolUse?.input);
  return blocks;
}

interface QueuedMessage {
  id: string;
  text: string;
  attachments: Attachment[];
  images: ImageInput[];
  context: EditorContext | undefined;
}

export class ChatSession {
  items: Item[] = [];
  private index = new Map<string, number>();
  private dirty = new Map<string, Item>();
  private flushTimer: NodeJS.Timeout | undefined;
  private saveTimer: NodeJS.Timeout | undefined;
  private loaded = false;
  private sdk: DroidSession | undefined;
  private connecting: Promise<DroidSession> | undefined;
  private status: SessionStatus = 'idle';
  private unread = false;
  private tokens: { input: number; output: number } | undefined;
  private context: { used: number; limit: number } | undefined;
  private perms = new Map<string, (value: ToolConfirmationOutcome) => void>();
  private asks = new Map<string, (result: { cancelled?: boolean; answers: { index: number; question: string; answer: string }[] }) => void>();
  private turnAbort = false;
  private queue: QueuedMessage[] = [];
  private steerNext: QueuedMessage | undefined;
  lastActive = Date.now();

  constructor(
    readonly record: SessionRecord,
    private readonly host: SessionHost,
  ) {}

  get id(): string {
    return this.record.id;
  }

  get isRunning(): boolean {
    return this.status === 'running' || this.status === 'waiting';
  }

  get isLive(): boolean {
    return !!this.sdk;
  }

  info(): SessionInfo {
    return {
      id: this.record.id,
      title: this.record.title,
      cwd: this.record.cwd,
      projectName: this.host.projectName(this.record.cwd),
      status: this.status,
      settings: this.record.settings,
      updatedAt: this.record.updatedAt,
      open: this.record.open,
      unread: this.unread,
      tokens: this.tokens,
      context: this.context,
      live: !!this.sdk,
      ...(this.record.linked ? { linkedProjects: this.record.linked.length } : {}),
      ...(this.record.collectionId ? { collectionId: this.record.collectionId } : {}),
      ...(this.queue.length ? { queued: this.queue.map((q) => ({ id: q.id, text: q.text })) } : {}),
    };
  }

  markRead(): void {
    if (this.unread) {
      this.unread = false;
      this.host.changed(this);
    }
  }

  // ----- transcript -----

  async ensureLoaded(): Promise<void> {
    if (this.loaded) return;
    this.loaded = true;
    try {
      const raw = await fs.readFile(this.host.transcriptFile(this.id), 'utf8');
      const items = JSON.parse(raw) as Item[];
      for (const item of items) {
        if ((item.kind === 'assistant' || item.kind === 'thinking') && item.streaming) item.streaming = false;
        if (item.kind === 'tool' && item.status === 'running') item.status = 'error';
        if (item.kind === 'permission' && !item.resolved) item.resolved = 'cancel';
        if (item.kind === 'ask' && !item.answered) item.answered = 'cancelled';
      }
      this.items = items;
      this.index = new Map(items.map((it, i) => [it.id, i]));
    } catch {
      // No transcript yet.
    }
  }

  private upsert(item: Item, immediate = false): void {
    const at = this.index.get(item.id);
    if (at === undefined) {
      this.index.set(item.id, this.items.length);
      this.items.push(item);
      if (this.items.length > MAX_ITEMS) {
        this.items.splice(0, this.items.length - MAX_ITEMS);
        this.index = new Map(this.items.map((it, i) => [it.id, i]));
      }
    } else {
      this.items[at] = item;
    }
    this.dirty.set(item.id, item);
    if (immediate) this.flush();
    else if (!this.flushTimer) this.flushTimer = setTimeout(() => this.flush(), 40);
    this.scheduleSave();
  }

  private find<T extends Item>(id: string): T | undefined {
    const at = this.index.get(id);
    return at === undefined ? undefined : (this.items[at] as T);
  }

  private flush(): void {
    if (this.flushTimer) clearTimeout(this.flushTimer);
    this.flushTimer = undefined;
    if (this.dirty.size === 0) return;
    const batch = [...this.dirty.values()];
    this.dirty.clear();
    this.host.items(this, batch);
  }

  private scheduleSave(): void {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = undefined;
      void this.saveNow();
    }, 1000);
  }

  async saveNow(): Promise<void> {
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = undefined;
    if (!this.loaded) return;
    try {
      const file = this.host.transcriptFile(this.id);
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, JSON.stringify(this.items));
    } catch (error) {
      this.host.log('Failed to save transcript: ' + String(error));
    }
  }

  async deleteTranscript(): Promise<void> {
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = undefined;
    this.loaded = false;
    await fs.rm(this.host.transcriptFile(this.id), { force: true });
  }

  notice(text: string): void {
    this.upsert({ id: 'n:' + randomUUID(), kind: 'notice', text }, true);
  }

  private fail(text: string): void {
    this.upsert({ id: 'e:' + randomUUID(), kind: 'error', text }, true);
  }

  private setStatus(status: SessionStatus): void {
    if (this.status === status) return;
    this.status = status;
    this.host.changed(this);
  }

  // ----- sdk lifecycle -----

  private async connect(): Promise<DroidSession> {
    if (this.sdk) return this.sdk;
    if (this.connecting) return this.connecting;
    this.connecting = this.doConnect().finally(() => {
      this.connecting = undefined;
    });
    return this.connecting;
  }

  private async doConnect(): Promise<DroidSession> {
    const execPath = this.host.resolveExec();
    if (!execPath) throw new Error('Droid CLI not found. Install it from https://docs.factory.ai/cli or set "droid.executablePath".');
    const apiKey = await this.host.getApiKey();
    const handlers = {
      execPath,
      ...(apiKey ? { apiKey } : {}),
      // The SDK narrows handler results per option; the outcome values come straight from its own option list.
      permissionHandler: ((req: any) => this.onPermission(req)) as any,
      askUserHandler: (req: any) => this.onAsk(req),
    };
    const { settings } = this.record;
    const mapped = approvalToSdk(settings.approval);
    let sdk: DroidSession;
    if (this.record.droidSessionId) {
      this.host.log('Resuming ' + this.record.droidSessionId);
      sdk = await resumeSession(this.record.droidSessionId, handlers);
      await this.pushSettings(sdk).catch((e) => this.host.log('settings sync failed: ' + String(e)));
    } else {
      sdk = await createSession({
        ...handlers,
        cwd: this.record.cwd,
        ...(settings.modelId ? { modelId: settings.modelId } : {}),
        ...(settings.reasoningEffort ? { reasoningEffort: settings.reasoningEffort as any } : {}),
        autonomyLevel: mapped.autonomyLevel,
        interactionMode: mapped.interactionMode,
        ...(this.record.linked ? { systemPrompt: { type: 'preset' as const, preset: 'droid' as const, append: linkedPrompt(this.record.cwd, this.record.linked) } } : {}),
      });
      this.record.droidSessionId = sdk.id;
      this.host.persist();
    }
    if (!settings.modelId && sdk.settings.modelId) settings.modelId = sdk.settings.modelId;
    if (!settings.reasoningEffort && sdk.settings.reasoningEffort) settings.reasoningEffort = sdk.settings.reasoningEffort;
    this.sdk = sdk;
    this.host.persist();
    this.host.changed(this);
    return sdk;
  }

  private async pushSettings(sdk: DroidSession): Promise<void> {
    const { settings } = this.record;
    const mapped = approvalToSdk(settings.approval);
    const params: Record<string, unknown> = {
      autonomyLevel: mapped.autonomyLevel,
      interactionMode: mapped.interactionMode,
    };
    if (settings.modelId) params.modelId = settings.modelId;
    if (settings.reasoningEffort) params.reasoningEffort = settings.reasoningEffort;
    await sdk.updateSettings(params as any);
  }

  async updateSettings(patch: Partial<SessionSettings>): Promise<void> {
    Object.assign(this.record.settings, patch);
    this.host.persist();
    this.host.changed(this);
    await this.host.rememberSettings(patch, { ...this.record.settings });
    if (this.sdk && !this.isRunning) {
      try {
        await this.pushSettings(this.sdk);
      } catch (error) {
        this.fail('Could not update settings: ' + (error instanceof Error ? error.message : String(error)));
      }
    }
  }

  async disposeProcess(): Promise<void> {
    const sdk = this.sdk;
    this.sdk = undefined;
    if (sdk) {
      try {
        await sdk.close();
      } catch (error) {
        this.host.log('close failed: ' + String(error));
      }
      this.host.changed(this);
    }
  }

  rename(title: string): void {
    this.record.title = title;
    this.host.persist();
    this.host.changed(this);
    void this.sdk?.rename({ title }).catch(() => undefined);
  }

  // ----- turns -----

  /**
   * While a turn is running, `steer` stops it and continues with the new message right away,
   * and `queue` holds the message until the turn finishes. When idle both just send.
   */
  async submit(mode: 'steer' | 'queue', text: string, attachments: Attachment[], images: ImageInput[], context: EditorContext | undefined): Promise<void> {
    if (!this.isRunning) return this.send(text, attachments, images, context);
    const entry: QueuedMessage = { id: randomUUID(), text, attachments, images, context };
    if (mode === 'queue') {
      this.queue.push(entry);
      this.host.changed(this);
      return;
    }
    this.steerNext = entry;
    await this.interrupt();
  }

  removeQueued(id: string): void {
    const before = this.queue.length;
    this.queue = this.queue.filter((q) => q.id !== id);
    if (this.queue.length !== before) this.host.changed(this);
  }

  async send(text: string, attachments: Attachment[], images: ImageInput[], context: EditorContext | undefined): Promise<void> {
    if (this.isRunning) {
      this.notice('Droid is still working. Stop the current turn before sending another message.');
      return;
    }
    await this.ensureLoaded();
    this.turnAbort = false;
    this.lastActive = Date.now();
    this.unread = false;

    this.upsert(
      {
        id: 'u:' + randomUUID(),
        kind: 'user',
        text,
        attachments: attachments.map((a) => a.label),
        images: images.length || undefined,
      },
      true,
    );
    if (!this.record.title || this.record.title === 'New session') {
      this.record.title = text.replace(/\s+/g, ' ').trim().slice(0, 60) || 'New session';
    }
    this.record.updatedAt = Date.now();
    this.record.open = true;
    this.setStatus('running');
    this.host.persist();

    let sdk: DroidSession;
    try {
      sdk = await this.connect();
    } catch (error) {
      this.fail(error instanceof Error ? error.message : String(error));
      this.setStatus('error');
      this.host.attention(this, 'error');
      return;
    }

    await this.pushSettings(sdk).catch((e) => this.host.log('settings sync failed: ' + String(e)));
    const prompt = this.buildPrompt(text, attachments, context);
    const options: Record<string, unknown> = { includePartialMessages: true };
    if (images.length) {
      options.images = images.map((i) => ({ type: 'base64', data: i.data, mediaType: i.mediaType }));
    }

    let failed = false;
    try {
      for await (const ev of sdk.stream(prompt, options as any) as AsyncIterable<any>) {
        this.onEvent(ev);
        if (ev.type === DroidMessageType.Result && !ev.success && !ev.interrupted) failed = true;
      }
    } catch (error) {
      failed = true;
      if (!this.turnAbort) this.fail(error instanceof Error ? error.message : String(error));
      this.host.log('stream error: ' + String(error));
    } finally {
      this.settleStreaming();
      this.cancelPending();
    }

    const changed = collectChanges(this.items, this.record.cwd, this.record.linked);
    if (changed.length) this.upsert({ id: 'c:' + randomUUID(), kind: 'changes', files: changed }, true);

    const steered = this.steerNext;
    this.steerNext = undefined;
    const next = steered ?? (failed || this.turnAbort ? undefined : this.queue.shift());

    this.record.updatedAt = Date.now();
    this.lastActive = Date.now();
    this.setStatus(failed ? 'error' : 'idle');
    this.unread = true;
    this.host.persist();
    this.host.changed(this);
    if (!next) this.host.attention(this, failed ? 'error' : 'done');
    await this.saveNow();
    void this.refreshContext();
    if (next) await this.send(next.text, next.attachments, next.images, next.context);
  }

  private async refreshContext(): Promise<void> {
    try {
      const stats = await this.sdk?.getContextStats();
      if (stats) {
        this.context = { used: stats.used, limit: stats.limit };
        this.host.changed(this);
      }
    } catch {
      // Context stats are informational only.
    }
  }

  private buildPrompt(text: string, attachments: Attachment[], context: EditorContext | undefined): string {
    const parts: string[] = [text];
    const blocks: string[] = [];
    for (const a of attachments) {
      const range = a.startLine ? ' lines="' + a.startLine + '-' + (a.endLine ?? a.startLine) + '"' : '';
      blocks.push(a.text ? '<selection path="' + a.path + '"' + range + '>\n' + a.text + '\n</selection>' : '<file path="' + a.path + '" />');
    }
    if (context) {
      let block = '<active_file path="' + context.path + '" />';
      if (context.selection && context.selection.text.trim()) {
        const s = context.selection;
        block = '<active_selection path="' + context.path + '" lines="' + s.startLine + '-' + s.endLine + '">\n' + s.text + '\n</active_selection>';
      }
      blocks.push(block);
    }
    if (blocks.length) parts.push('\n\n<ide_context>\n' + blocks.join('\n') + '\n</ide_context>');
    return parts.join('');
  }

  async interrupt(): Promise<void> {
    if (!this.isRunning) return;
    this.turnAbort = true;
    this.cancelPending();
    try {
      await this.sdk?.interrupt();
    } catch (error) {
      this.host.log('interrupt failed: ' + String(error));
    }
  }

  async compact(): Promise<void> {
    await this.ensureLoaded();
    try {
      const sdk = await this.connect();
      this.notice('Compacting conversation…');
      const outcome: any = await sdk.compact();
      if (outcome?.session?.id) {
        this.sdk = outcome.session;
        this.record.droidSessionId = outcome.session.id;
        this.host.persist();
      }
      this.notice('Conversation compacted' + (typeof outcome?.removedCount === 'number' ? ' (' + outcome.removedCount + ' messages summarized).' : '.'));
    } catch (error) {
      this.fail('Compact failed: ' + (error instanceof Error ? error.message : String(error)));
    }
  }

  private settleStreaming(): void {
    for (const item of this.items) {
      if ((item.kind === 'assistant' || item.kind === 'thinking') && item.streaming) {
        this.upsert({ ...item, streaming: false });
      } else if (item.kind === 'tool' && item.status === 'running') {
        this.upsert({ ...item, status: this.turnAbort ? 'error' : 'done' });
      }
    }
    this.flush();
  }

  // ----- stream events -----

  private onEvent(ev: any): void {
    switch (ev.type) {
      case DroidMessageType.AssistantTextDelta: {
        const id = 'a:' + ev.messageId + ':' + ev.blockIndex;
        const prev = this.find<Extract<Item, { kind: 'assistant' }>>(id);
        this.upsert({ id, kind: 'assistant', text: (prev?.text ?? '') + ev.text, streaming: true });
        break;
      }
      case DroidMessageType.AssistantTextComplete: {
        const id = 'a:' + ev.messageId + ':' + (ev.blockIndex ?? 0);
        const prev = this.find<Extract<Item, { kind: 'assistant' }>>(id);
        if (prev) this.upsert({ ...prev, text: typeof ev.text === 'string' && ev.text ? ev.text : prev.text, streaming: false });
        break;
      }
      case DroidMessageType.AssistantMessageRetracted:
        break;
      case DroidMessageType.ThinkingTextDelta: {
        const id = 't:' + ev.messageId + ':' + ev.blockIndex;
        const prev = this.find<Extract<Item, { kind: 'thinking' }>>(id);
        this.upsert({ id, kind: 'thinking', text: (prev?.text ?? '') + ev.text, streaming: true });
        break;
      }
      case DroidMessageType.ThinkingTextComplete: {
        const id = 't:' + ev.messageId + ':' + (ev.blockIndex ?? 0);
        const prev = this.find<Extract<Item, { kind: 'thinking' }>>(id);
        if (prev) this.upsert({ ...prev, streaming: false });
        break;
      }
      case DroidMessageType.ToolCallDelta: {
        const use = ev.toolUse;
        if (!use?.id) break;
        const id = 'k:' + use.id;
        const prev = this.find<Extract<Item, { kind: 'tool' }>>(id);
        this.upsert({ id, kind: 'tool', name: use.name, input: use.input, status: 'running', output: prev?.output, parentId: prev?.parentId });
        break;
      }
      case DroidMessageType.ToolCall: {
        const id = 'k:' + ev.toolUseId;
        const prev = this.find<Extract<Item, { kind: 'tool' }>>(id);
        this.upsert({ id, kind: 'tool', name: ev.name, input: ev.input, status: 'running', output: prev?.output, parentId: prev?.parentId }, true);
        break;
      }
      case DroidMessageType.Assistant: {
        const blocks = ev.message?.content;
        if (!Array.isArray(blocks)) break;
        for (const block of blocks) {
          if (block?.type === 'tool_use' && block.scriptExecution?.outerToolUseId) {
            const tool = this.find<Extract<Item, { kind: 'tool' }>>('k:' + block.id);
            if (tool) this.upsert({ ...tool, parentId: 'k:' + block.scriptExecution.outerToolUseId });
          }
        }
        if (ev.message?.visibility === 'llm_only' || ev.message?.visibility === 'user_only') break;
        const textBlocks = blocks.filter((b: any) => b?.type === 'text');
        if (textBlocks.length && !this.items.some((it) => it.id.startsWith('a:' + ev.message.id + ':'))) {
          this.upsert({ id: 'a:' + ev.message.id + ':0', kind: 'assistant', text: ev.text || textBlocks.map((b: any) => b.text).join('') }, true);
        }
        break;
      }
      case DroidMessageType.ToolProgress: {
        const id = 'k:' + ev.toolUseId;
        const prev = this.find<Extract<Item, { kind: 'tool' }>>(id);
        if (!prev) break;
        const out = ev.update?.fullOutput ?? (typeof ev.content === 'string' && ev.content ? ev.content : undefined);
        if (out) this.upsert({ ...prev, output: clip(String(out)) });
        break;
      }
      case DroidMessageType.ToolResult: {
        const id = 'k:' + ev.toolUseId;
        const prev = this.find<Extract<Item, { kind: 'tool' }>>(id);
        const output = clip(contentToText(ev.content));
        this.upsert(
          prev
            ? { ...prev, status: ev.isError ? 'error' : 'done', output }
            : { id, kind: 'tool', name: ev.toolName, input: {}, status: ev.isError ? 'error' : 'done', output },
          true,
        );
        break;
      }
      case DroidMessageType.WorkingStateChanged:
        if (this.status !== 'waiting' || ev.state !== 'waiting_for_tool_confirmation') {
          if (ev.state !== 'idle') this.setStatus(this.perms.size || this.asks.size ? 'waiting' : 'running');
        }
        break;
      case DroidMessageType.TokenUsageUpdate:
        this.tokens = { input: ev.inputTokens ?? 0, output: ev.outputTokens ?? 0 };
        this.host.changed(this);
        break;
      case DroidMessageType.SessionTitleUpdated:
        if (ev.title) {
          this.record.title = ev.title;
          this.host.persist();
          this.host.changed(this);
        }
        break;
      case DroidMessageType.Error:
        this.fail(ev.message ?? 'Unknown error');
        break;
      case DroidMessageType.Result:
        if (ev.interrupted) {
          if (!this.steerNext) this.notice('Stopped.');
        }
        else if (!ev.success && ev.error?.message && !this.items.some((i) => i.kind === 'error' && i.text === ev.error.message)) this.fail(ev.error.message);
        break;
      default:
        break;
    }
  }

  // ----- permissions / questions -----

  private onPermission(req: any): Promise<ToolConfirmationOutcome> {
    const requestId = randomUUID();
    this.upsert(
      {
        id: 'p:' + requestId,
        kind: 'permission',
        requestId,
        blocks: describePermission(req),
        options: (req.options ?? []).map((o: any) => ({ label: o.label, value: o.value })),
      },
      true,
    );
    this.setStatus('waiting');
    this.host.attention(this, 'approval');
    return new Promise((resolve) => this.perms.set(requestId, resolve));
  }

  answerPermission(requestId: string, value: string): void {
    const resolve = this.perms.get(requestId);
    if (!resolve) return;
    this.perms.delete(requestId);
    const item = this.find<Extract<Item, { kind: 'permission' }>>('p:' + requestId);
    if (item) this.upsert({ ...item, resolved: value }, true);
    this.setStatus('running');
    resolve(value as ToolConfirmationOutcome);
  }

  private onAsk(req: any): Promise<{ cancelled?: boolean; answers: { index: number; question: string; answer: string }[] }> {
    const requestId = randomUUID();
    this.upsert(
      {
        id: 'q:' + requestId,
        kind: 'ask',
        requestId,
        questions: (req.questions ?? []).map((q: any) => ({
          index: q.index,
          topic: q.topic ?? '',
          question: q.question,
          options: q.options ?? [],
          descriptions: q.optionDescriptions,
          multiSelect: q.multiSelect,
        })),
      },
      true,
    );
    this.setStatus('waiting');
    this.host.attention(this, 'question');
    return new Promise((resolve) => this.asks.set(requestId, resolve));
  }

  answerAsk(requestId: string, answers: { index: number; question: string; answer: string }[] | 'cancelled'): void {
    const resolve = this.asks.get(requestId);
    if (!resolve) return;
    this.asks.delete(requestId);
    const item = this.find<Extract<Item, { kind: 'ask' }>>('q:' + requestId);
    if (item) this.upsert({ ...item, answered: answers === 'cancelled' ? 'cancelled' : answers.map((a) => ({ index: a.index, answer: a.answer })) }, true);
    this.setStatus('running');
    resolve(answers === 'cancelled' ? { cancelled: true, answers: [] } : { answers });
  }

  private cancelPending(): void {
    for (const id of [...this.perms.keys()]) this.answerPermission(id, ToolConfirmationOutcome.Cancel);
    for (const id of [...this.asks.keys()]) this.answerAsk(id, 'cancelled');
  }
}
