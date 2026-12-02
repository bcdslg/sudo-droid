export type Approval = 'plan' | 'ask' | 'low' | 'medium' | 'high';
export type SessionStatus = 'idle' | 'running' | 'waiting' | 'error';

export interface Project {
  /** Absolute folder path, also used as the project id. */
  id: string;
  name: string;
  path: string;
}

export interface Collection {
  id: string;
  name: string;
  projects: Project[];
  /** Derived from the open VS Code workspace; not stored in settings. */
  virtual?: boolean;
}

export interface SessionSettings {
  modelId: string;
  reasoningEffort: string;
  approval: Approval;
}

export interface SessionInfo {
  id: string;
  title: string;
  cwd: string;
  projectName: string;
  status: SessionStatus;
  settings: SessionSettings;
  updatedAt: number;
  open: boolean;
  /** Finished or needs attention while the user looked at another session. */
  unread: boolean;
  tokens?: { input: number; output: number };
  /** Estimated context window occupancy after the last turn. */
  context?: { used: number; limit: number };
  /** True when a Droid process is attached (needed to switch model/approval live). */
  live: boolean;
  /** Number of projects the session can work across (collection session); undefined for a single project. */
  linkedProjects?: number;
  /** Collection the session was started in. */
  collectionId?: string;
  /** Messages waiting for the current turn to finish. */
  queued?: { id: string; text: string }[];
}

export interface HistoryEntry {
  id: string;
  /** Droid session id of a session created outside this extension (e.g. the CLI). */
  droidSessionId: string;
  title: string;
  cwd: string;
  projectName: string;
  updatedAt: number;
  /** Present when the entry is already a local session. */
  localId?: string;
}

export interface ModelOption {
  id: string;
  name: string;
  efforts: string[];
  defaultEffort?: string;
  custom?: boolean;
}

export interface Attachment {
  id: string;
  label: string;
  path: string;
  startLine?: number;
  endLine?: number;
  /** Selected text, when the attachment is a selection. */
  text?: string;
}

export interface ImageInput {
  mediaType: string;
  data: string;
  name?: string;
}

export interface PermissionOption {
  label: string;
  value: string;
}

export type PermissionBlock =
  | { kind: 'exec'; command: string; impact?: string; reason?: string }
  | { kind: 'create'; path: string; content: string }
  | { kind: 'edit'; path: string; oldText?: string; newText?: string; patch?: string }
  | { kind: 'markdown'; title?: string; text: string }
  | { kind: 'text'; text: string };

export type Item =
  | { id: string; kind: 'user'; text: string; attachments?: string[]; images?: number }
  | { id: string; kind: 'assistant'; text: string; streaming?: boolean }
  | { id: string; kind: 'thinking'; text: string; streaming?: boolean }
  | {
      id: string;
      kind: 'tool';
      name: string;
      input: unknown;
      status: 'running' | 'done' | 'error';
      output?: string;
      parentId?: string;
    }
  | {
      id: string;
      kind: 'permission';
      requestId: string;
      blocks: PermissionBlock[];
      options: PermissionOption[];
      resolved?: string;
    }
  | {
      id: string;
      kind: 'ask';
      requestId: string;
      questions: { index: number; topic: string; question: string; options: string[]; descriptions?: string[]; multiSelect?: boolean }[];
      answered?: { index: number; answer: string }[] | 'cancelled';
    }
  | { id: string; kind: 'changes'; files: ChangedFile[] }
  | { id: string; kind: 'notice'; text: string }
  | { id: string; kind: 'error'; text: string };

export interface FileEdit {
  oldText?: string;
  newText?: string;
  patch?: string;
  content?: string;
}

export interface ChangedFile {
  path: string;
  /** Path shown to the user, relative to the project it belongs to. */
  rel: string;
  status: 'created' | 'modified' | 'deleted';
  added: number;
  removed: number;
  edits: FileEdit[];
}

export interface AppState {
  collections: Collection[];
  activeCollectionId: string;
  sessions: SessionInfo[];
  activeSessionId: string | undefined;
  models: ModelOption[];
  droidError?: string;
  defaults: SessionSettings;
  includeEditorContext: boolean;
  showThinking: boolean;
  language: string;
}

export interface EditorContext {
  path: string;
  relativePath: string;
  selection?: { startLine: number; endLine: number; text: string };
}

export type HostMessage =
  | { type: 'state'; state: AppState }
  | { type: 'session'; session: SessionInfo }
  | { type: 'sessionRemoved'; id: string }
  | { type: 'transcript'; sessionId: string; items: Item[] }
  | { type: 'items'; sessionId: string; items: Item[] }
  | { type: 'history'; entries: HistoryEntry[] }
  | { type: 'attach'; attachment: Attachment }
  | { type: 'editorContext'; context: EditorContext | undefined }
  | { type: 'files'; reqId: number; files: { path: string; relative: string }[] }
  | { type: 'focusComposer' };

export type WebviewMessage =
  | { type: 'ready' }
  | { type: 'send'; sessionId: string; text: string; attachments: Attachment[]; images: ImageInput[]; withContext: boolean; mode?: 'steer' | 'queue' }
  | { type: 'unqueue'; sessionId: string; id: string }
  | { type: 'stop'; sessionId: string }
  | { type: 'newSession'; projectId?: string }
  | { type: 'openSession'; id: string }
  | { type: 'closeSession'; id: string }
  | { type: 'deleteSession'; id: string }
  | { type: 'renameSession'; id: string }
  | { type: 'setSettings'; sessionId?: string; patch: Partial<SessionSettings> }
  | { type: 'permission'; sessionId: string; requestId: string; value: string }
  | { type: 'ask'; sessionId: string; requestId: string; answers: { index: number; question: string; answer: string }[] | 'cancelled' }
  | { type: 'openFile'; path: string; line?: number }
  | { type: 'searchFiles'; reqId: number; sessionId: string; query: string }
  | { type: 'selectCollection'; id: string }
  | { type: 'command'; id: string }
  | { type: 'requestHistory'; all: boolean }
  | { type: 'openLink'; url: string }
  | { type: 'dropUris'; sessionId: string; uris: string[] }
  | { type: 'openHistory'; entry: HistoryEntry }
  | { type: 'compact'; sessionId: string }
  | { type: 'copy'; text: string };
