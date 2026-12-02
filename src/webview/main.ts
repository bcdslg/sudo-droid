import type {
  AppState,
  Approval,
  Attachment,
  EditorContext,
  HistoryEntry,
  HostMessage,
  ImageInput,
  Item,
  SessionInfo,
  WebviewMessage,
} from '../shared';
import {
  type CardActions,
  activityBodyOf,
  childrenOf,
  createActivityGroup,
  createToolCard,
  renderAsk,
  renderChanges,
  renderPermission,
  updateActivityGroup,
  updateToolCard,
} from './cards';
import { basename, el, icon, relativeTime } from './dom';
import { setLanguage, t, type Key } from './i18n';
import { parseFileRef, renderMarkdown } from './markdown';

declare function acquireVsCodeApi(): { postMessage(message: unknown): void };
const api = acquireVsCodeApi();
const post = (message: WebviewMessage): void => api.postMessage(message);

interface Draft {
  text: string;
  attachments: Attachment[];
  images: ImageInput[];
}

interface MenuItem {
  label?: string;
  checked?: boolean;
  separator?: boolean;
  disabled?: boolean;
  onClick?: () => void;
}

const APPROVALS: Approval[] = ['plan', 'ask', 'low', 'medium', 'high'];
const SLASH: { cmd: string; key: Key }[] = [
  { cmd: 'new', key: 'slash_new' },
  { cmd: 'plan', key: 'slash_plan' },
  { cmd: 'compact', key: 'slash_compact' },
  { cmd: 'rename', key: 'slash_rename' },
  { cmd: 'history', key: 'slash_history' },
  { cmd: 'stop', key: 'slash_stop' },
];

let state: AppState | undefined;
let sessions: SessionInfo[] = [];
let activeId: string | undefined;
let editorCtx: EditorContext | undefined;
let ctxEnabled = true;
let ctxInitialised = false;
let historyOpen = false;
let historyAll = false;
let historyQuery = '';
let history: HistoryEntry[] = [];
let composerFor: string | undefined;
let attachments: Attachment[] = [];
let images: ImageInput[] = [];
let stick = true;
let fileReq = 0;
let popup: { kind: 'slash' | 'file'; items: { label: string; detail?: string; run: () => void }[]; index: number } | undefined;
let pendingSend: { text: string; attachments: Attachment[]; images: ImageInput[] } | undefined;
let planBackup: Approval | undefined;

const transcripts = new Map<string, Item[]>();
const drafts = new Map<string, Draft>();
const sentHistory = new Map<string, string[]>();
const itemEls = new Map<string, HTMLElement>();
const childSets = new Map<string, Set<string>>();
const itemData = new Map<string, Item>();
const itemGroup = new Map<string, HTMLElement>();
const groupItemIds = new Map<HTMLElement, Set<string>>();
let historyCursor = -1;

// ----- layout -----

const app = document.getElementById('app')!;
const top = el('div', 'topbar');
const stage = el('div', 'stage');
const messagesEl = el('div', 'messages');
const statusEl = el('div', 'status-line');
const emptyEl = el('div', 'empty');
const historyEl = el('div', 'history');
const composer = el('div', 'composer');
const chipsEl = el('div', 'chips');
const queueEl = el('div', 'queue hidden');
const hintEl = el('div', 'composer-hint hidden');
const popupEl = el('div', 'popup hidden');
const input = el('textarea', 'input');
const bar = el('div', 'bar');
messagesEl.append(statusEl);
stage.append(messagesEl, emptyEl, historyEl);
input.rows = 1;
input.spellcheck = false;
composer.append(queueEl, chipsEl, popupEl, input, hintEl, bar);
app.append(top, stage, composer);

const actions: CardActions = {
  openFile: (path, line) => post({ type: 'openFile', path, line }),
  answerPermission: (requestId, value) => activeId && post({ type: 'permission', sessionId: activeId, requestId, value }),
  answerAsk: (requestId, answers) => activeId && post({ type: 'ask', sessionId: activeId, requestId, answers }),
};

const active = (): SessionInfo | undefined => sessions.find((s) => s.id === activeId);

// ----- menus -----

let openMenu: HTMLElement | undefined;
function closeMenu(): void {
  openMenu?.remove();
  openMenu = undefined;
}

function showMenu(anchor: HTMLElement, items: MenuItem[], align: 'left' | 'right' = 'left'): void {
  closeMenu();
  const menu = el('div', 'menu');
  for (const item of items) {
    if (item.separator) {
      menu.append(el('div', 'menu-sep'));
      continue;
    }
    const row = el('div', 'menu-item' + (item.disabled ? ' disabled' : ''));
    row.append(el('span', 'menu-check', item.checked ? '✓' : ''), el('span', 'menu-label', item.label ?? ''));
    row.addEventListener('click', () => {
      if (item.disabled) return;
      closeMenu();
      item.onClick?.();
    });
    menu.append(row);
  }
  document.body.append(menu);
  const rect = anchor.getBoundingClientRect();
  const width = Math.min(menu.offsetWidth, window.innerWidth - 8);
  const left = align === 'left' ? rect.left : rect.right - width;
  menu.style.left = Math.max(4, Math.min(left, window.innerWidth - width - 4)) + 'px';
  const below = rect.bottom + 4;
  menu.style.top = (below + menu.offsetHeight > window.innerHeight ? Math.max(4, rect.top - menu.offsetHeight - 4) : below) + 'px';
  openMenu = menu;
}

document.addEventListener('mousedown', (e) => {
  if (openMenu && !openMenu.contains(e.target as Node) && !(e.target as HTMLElement).closest('[data-menu-anchor]')) closeMenu();
  if (popup && !popupEl.contains(e.target as Node) && e.target !== input) closePopup();
});

function iconButton(name: string, title: string, onClick: (e: MouseEvent) => void): HTMLButtonElement {
  const btn = el('button', 'icon-btn');
  btn.title = title;
  btn.setAttribute('aria-label', title);
  btn.append(icon(name, 15));
  btn.addEventListener('click', onClick);
  return btn;
}

// ----- top bar & tabs -----

function projectForCwd(cwd: string): string | undefined {
  const lower = cwd.toLowerCase().replace(/\\/g, '/');
  return state?.collections
    .find((c) => c.id === state!.activeCollectionId)
    ?.projects.filter((p) => lower === p.path.toLowerCase().replace(/\\/g, '/') || lower.startsWith(p.path.toLowerCase().replace(/\\/g, '/') + '/'))
    .sort((a, b) => b.path.length - a.path.length)[0]?.id;
}

function renderTop(): void {
  if (!state) return;
  const coll = state.collections.find((c) => c.id === state!.activeCollectionId) ?? state.collections[0];
  const editable = !!coll && !coll.virtual;
  const session = active();

  const title = el('div', 'top-title');
  title.append(icon('folder', 14), el('span', 'coll-name', coll?.virtual ? basename(coll.name) || t('workspace') : coll?.name ?? ''));
  if (session && !historyOpen) {
    const dot = el('span', 'dot dot-' + session.status);
    title.append(el('span', 'top-sep', '›'), dot, el('span', 'top-session', session.title));
    title.title = session.title + '\n' + session.cwd;
  } else if (historyOpen) {
    title.append(el('span', 'top-sep', '›'), el('span', 'top-session', t('history')));
  }

  const moreBtn = iconButton('chevron', t('collection'), () => {
    showMenu(moreBtn, [
      { label: t('newCollection'), onClick: () => post({ type: 'command', id: 'droid.createCollection' }) },
      { label: t('addFolder'), onClick: () => post({ type: 'command', id: 'droid.addProject' }) },
      { label: t('addWorkspace'), onClick: () => post({ type: 'command', id: 'droid.addWorkspaceFolders' }) },
      { label: t('removeProject'), disabled: !editable, onClick: () => post({ type: 'command', id: 'droid.removeProject' }) },
      { separator: true },
      { label: t('renameCollection'), disabled: !editable, onClick: () => post({ type: 'command', id: 'droid.renameCollection' }) },
      { label: t('deleteCollection'), disabled: !editable, onClick: () => post({ type: 'command', id: 'droid.deleteCollection' }) },
      { separator: true },
      { label: t('setApiKey'), onClick: () => post({ type: 'command', id: 'droid.setApiKey' }) },
    ], 'right');
  });
  moreBtn.dataset.menuAnchor = '1';
  const historyBtn = iconButton('history', t('history'), () => toggleHistory());
  historyBtn.classList.toggle('active', historyOpen);
  const newBtn = iconButton('plus', t('newSession'), () => {
    historyOpen = false;
    post({ type: 'newSession' });
    renderStage();
  });
  top.replaceChildren(title, historyBtn, newBtn, moreBtn);
}

// ----- stage: messages / empty / history -----

function renderStage(): void {
  const session = active();
  historyEl.classList.toggle('hidden', !historyOpen);
  messagesEl.classList.toggle('hidden', historyOpen || !session);
  emptyEl.classList.toggle('hidden', historyOpen || !!session);
  composer.classList.toggle('hidden', historyOpen);
  if (historyOpen) renderHistory();
  else if (!session) renderEmpty();
  renderTop();
}

function renderEmpty(): void {
  const coll = state?.collections.find((c) => c.id === state!.activeCollectionId);
  const box = el('div', 'hero');
  box.append(el('div', 'hero-title', t('emptyTitle')), el('div', 'hero-hint', t('emptyHint')));
  if (state?.droidError) {
    const err = el('div', 'callout error', state.droidError);
    const key = el('button', 'btn', t('setApiKey'));
    key.addEventListener('click', () => post({ type: 'command', id: 'droid.setApiKey' }));
    box.append(err, key);
  }
  if (!coll || coll.projects.length === 0) {
    box.append(el('div', 'hero-hint', t('noProjects')));
    const add = el('button', 'btn primary', t('addFolder'));
    add.addEventListener('click', () => post({ type: 'command', id: 'droid.addProject' }));
    box.append(add);
  } else {
    if (coll.projects.length > 1) box.append(el('div', 'hero-hint linked-hint', t('linkedHint').replace('{n}', String(coll.projects.length))));
    box.append(el('div', 'hero-label', t('startIn')));
    const list = el('div', 'project-list');
    for (const p of coll.projects) {
      const btn = el('button', 'project-btn');
      btn.title = p.path;
      btn.append(icon('folder', 14), el('span', 'project-name', p.name), el('span', 'project-path', p.path));
      btn.addEventListener('click', () => post({ type: 'newSession', projectId: p.id }));
      list.append(btn);
    }
    box.append(list);
  }
  emptyEl.replaceChildren(box);
}

function toggleHistory(): void {
  historyOpen = !historyOpen;
  if (historyOpen) post({ type: 'requestHistory', all: historyAll });
  renderStage();
}

function renderHistory(): void {
  const head = el('div', 'history-head');
  const search = el('input', 'search');
  search.type = 'search';
  search.placeholder = t('searchHistory');
  search.value = historyQuery;
  search.addEventListener('input', () => {
    historyQuery = search.value;
    renderHistoryList(list);
  });
  const allLabel = el('label', 'check');
  const all = el('input');
  all.type = 'checkbox';
  all.checked = historyAll;
  all.addEventListener('change', () => {
    historyAll = all.checked;
    post({ type: 'requestHistory', all: historyAll });
  });
  allLabel.append(all, el('span', '', t('allProjects')));
  head.append(search, allLabel);
  const list = el('div', 'history-list');
  historyEl.replaceChildren(head, list);
  renderHistoryList(list);
  search.focus();
}

function renderHistoryList(list: HTMLElement): void {
  const q = historyQuery.trim().toLowerCase();
  const entries = history.filter((h) => !q || h.title.toLowerCase().includes(q) || h.projectName.toLowerCase().includes(q));
  if (entries.length === 0) {
    list.replaceChildren(el('div', 'muted pad', t('noHistory')));
    return;
  }
  const groups = new Map<string, HistoryEntry[]>();
  for (const e of entries) groups.set(e.projectName, [...(groups.get(e.projectName) ?? []), e]);
  const nodes: HTMLElement[] = [];
  for (const [name, group] of groups) {
    nodes.push(el('div', 'history-group', name));
    for (const entry of group) {
      const row = el('div', 'history-row');
      row.title = entry.cwd;
      row.append(el('span', 'history-title', entry.title), el('span', 'history-time', relativeTime(entry.updatedAt, state?.language ?? 'en')));
      if (entry.localId) {
        const del = iconButton('x', t('delete'), (e) => {
          e.stopPropagation();
          post({ type: 'deleteSession', id: entry.localId! });
        });
        row.append(del);
      }
      row.addEventListener('click', () => {
        historyOpen = false;
        post({ type: 'openHistory', entry });
        renderStage();
      });
      nodes.push(row);
    }
  }
  list.replaceChildren(...nodes);
}

// ----- transcript rendering -----

function nearBottom(): boolean {
  return messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight < 80;
}

let scrollQueued = false;
function scrollToEnd(): void {
  if (!stick || scrollQueued) return;
  scrollQueued = true;
  requestAnimationFrame(() => {
    scrollQueued = false;
    messagesEl.scrollTop = messagesEl.scrollHeight;
  });
}

messagesEl.addEventListener('scroll', () => {
  stick = nearBottom();
});

function childCountOf(id: string): number {
  return childSets.get(id)?.size ?? 0;
}

function refreshGroup(group: HTMLElement): void {
  const ids = groupItemIds.get(group);
  if (!ids || ids.size === 0 || activityBodyOf(group).childElementCount === 0) {
    group.remove();
    groupItemIds.delete(group);
    return;
  }
  const items: Item[] = [];
  for (const id of ids) {
    const it = itemData.get(id);
    if (it) items.push(it);
  }
  updateActivityGroup(group, items, childCountOf);
}

function ensureTrailingActivity(): HTMLElement {
  const prev = statusEl.previousElementSibling;
  if (prev instanceof HTMLElement && prev.classList.contains('activity')) return prev;
  const group = createActivityGroup();
  groupItemIds.set(group, new Set());
  messagesEl.insertBefore(group, statusEl);
  return group;
}

function registerInGroup(id: string, group: HTMLElement): void {
  const old = itemGroup.get(id);
  if (old && old !== group) {
    groupItemIds.get(old)?.delete(id);
    refreshGroup(old);
  }
  itemGroup.set(id, group);
  let set = groupItemIds.get(group);
  if (!set) groupItemIds.set(group, (set = new Set()));
  set.add(id);
}

function rebuildMessages(): void {
  for (const node of Array.from(messagesEl.children)) if (node !== statusEl) node.remove();
  itemEls.clear();
  childSets.clear();
  itemData.clear();
  itemGroup.clear();
  groupItemIds.clear();
  const items = (activeId && transcripts.get(activeId)) || [];
  for (const item of items) renderItem(item);
  stick = true;
  renderStatus();
  scrollToEnd();
}

function renderItem(item: Item): void {
  itemData.set(item.id, item);
  let node = itemEls.get(item.id);
  const created = !node;
  switch (item.kind) {
    case 'user': {
      node ??= el('div', 'msg user');
      node.replaceChildren(el('div', 'user-text', item.text));
      if (item.attachments?.length || item.images) {
        const row = el('div', 'user-chips');
        for (const a of item.attachments ?? []) row.append(el('span', 'chip', a));
        if (item.images) row.append(el('span', 'chip', '🖼 ' + item.images));
        node.append(row);
      }
      break;
    }
    case 'assistant': {
      node ??= el('div', 'msg assistant');
      let md = node.querySelector<HTMLElement>('.md');
      if (!md) {
        md = el('div', 'md');
        node.append(md);
      }
      renderMarkdown(item.text, md);
      node.classList.toggle('streaming', !!item.streaming);
      break;
    }
    case 'thinking': {
      if (state && !state.showThinking) return;
      if (!node) {
        node = el('div', 'thinking');
        const head = el('div', 'thinking-head');
        head.addEventListener('click', () => node!.classList.toggle('open'));
        node.append(head, el('div', 'thinking-body'));
      }
      const head = node.querySelector<HTMLElement>('.thinking-head')!;
      head.replaceChildren(icon('chevron', 12), el('span', '', t('thinking') + (item.streaming ? '…' : '')));
      node.classList.toggle('streaming', !!item.streaming);
      node.querySelector('.thinking-body')!.textContent = item.text;
      break;
    }
    case 'tool': {
      node ??= createToolCard();
      updateToolCard(node, item, childCountOf(item.id), actions);
      break;
    }
    case 'permission': {
      const next = renderPermission(item, actions);
      if (node) node.replaceWith(next);
      node = next;
      break;
    }
    case 'ask': {
      const next = renderAsk(item, actions);
      if (node) node.replaceWith(next);
      node = next;
      break;
    }
    case 'changes': {
      const next = renderChanges(item, actions);
      if (node) node.replaceWith(next);
      node = next;
      break;
    }
    case 'notice':
      node ??= el('div', 'notice', item.text);
      break;
    case 'error':
      node ??= el('div', 'callout error', item.text);
      break;
  }
  if (!node) return;
  itemEls.set(item.id, node);
  const isActivity = item.kind === 'tool' || item.kind === 'thinking';
  const parentId = item.kind === 'tool' ? item.parentId : undefined;
  const parent = parentId ? itemEls.get(parentId) : undefined;
  const attachToParent = (): void => {
    if (!parent || !parentId) return;
    const target = childrenOf(parent);
    if (node!.parentElement !== target) target.append(node!);
    let set = childSets.get(parentId);
    if (!set) childSets.set(parentId, (set = new Set()));
    set.add(item.id);
    const parentItem = itemData.get(parentId);
    if (parentItem?.kind === 'tool') updateToolCard(parent, parentItem, set.size, actions);
    const parentGroup = itemGroup.get(parentId);
    if (parentGroup) {
      registerInGroup(item.id, parentGroup);
      refreshGroup(parentGroup);
    }
  };
  if (created || !node.isConnected) {
    if (parent) {
      attachToParent();
    } else if (isActivity) {
      const group = ensureTrailingActivity();
      activityBodyOf(group).append(node);
      registerInGroup(item.id, group);
      refreshGroup(group);
    } else {
      messagesEl.insertBefore(node, statusEl);
    }
  } else if (parent && node.parentElement !== childrenOf(parent)) {
    // The parent link arrives after the card was first shown at the top level.
    attachToParent();
  } else if (isActivity) {
    const group = itemGroup.get(item.id);
    if (group) refreshGroup(group);
  }
}

function renderQueue(s: SessionInfo | undefined): void {
  const running = !!s && (s.status === 'running' || s.status === 'waiting');
  const mod = /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘' : 'Ctrl';
  hintEl.textContent = t('steerHint').replace('{mod}', mod);
  hintEl.classList.toggle('hidden', !running);
  const rows = (s?.queued ?? []).map((q) => {
    const row = el('div', 'queued');
    const rm = iconButton('x', t('removeQueued'), () => post({ type: 'unqueue', sessionId: s!.id, id: q.id }));
    row.append(el('span', 'queued-label', t('queuedLabel')), el('span', 'queued-text', q.text), rm);
    return row;
  });
  queueEl.replaceChildren(...rows);
  queueEl.classList.toggle('hidden', rows.length === 0);
}

function renderStatus(): void {
  const s = active();
  renderQueue(s);
  statusEl.className = 'status-line' + (s && (s.status === 'running' || s.status === 'waiting') ? ' on ' + s.status : '');
  statusEl.replaceChildren();
  if (s && (s.status === 'running' || s.status === 'waiting')) {
    statusEl.append(el('span', 'pulse'), el('span', '', s.status === 'waiting' ? t('waiting') : t('working')));
  }
}

messagesEl.addEventListener('click', (e) => {
  const target = e.target as HTMLElement;
  const copy = target.closest<HTMLElement>('.copy-btn');
  if (copy) {
    const code = copy.closest('.codeblock')?.querySelector('code')?.textContent ?? '';
    post({ type: 'copy', text: code });
    copy.textContent = t('copied');
    setTimeout(() => (copy.textContent = t('copy')), 1200);
    return;
  }
  const fileLink = target.closest<HTMLElement>('.file-link');
  if (fileLink?.dataset.path) {
    const ref = parseFileRef(fileLink.dataset.path);
    post({ type: 'openFile', path: ref.path, line: ref.line });
    return;
  }
  const anchor = target.closest('a');
  if (anchor && anchor.getAttribute('href')) {
    e.preventDefault();
    post({ type: 'openLink', url: anchor.getAttribute('href')! });
  }
});

// ----- composer -----

function saveDraft(): void {
  if (composerFor) drafts.set(composerFor, { text: input.value, attachments, images });
}

function loadDraft(): void {
  const d = activeId ? drafts.get(activeId) : undefined;
  input.value = d?.text ?? '';
  attachments = d?.attachments ?? [];
  images = d?.images ?? [];
  composerFor = activeId;
  historyCursor = -1;
  autosize();
  renderChips();
}

function autosize(): void {
  input.style.height = 'auto';
  input.style.height = Math.min(input.scrollHeight, 220) + 'px';
}

function renderChips(): void {
  const nodes: HTMLElement[] = [];
  if (editorCtx && state?.includeEditorContext) {
    const chip = el('span', 'chip ctx' + (ctxEnabled ? '' : ' off'));
    chip.title = t('useContext');
    chip.append(icon('eye', 12), el('span', '', editorCtx.relativePath + (editorCtx.selection ? ' (' + editorCtx.selection.startLine + (editorCtx.selection.endLine !== editorCtx.selection.startLine ? '-' + editorCtx.selection.endLine : '') + ')' : '')));
    chip.addEventListener('click', () => {
      ctxEnabled = !ctxEnabled;
      renderChips();
    });
    nodes.push(chip);
  }
  for (const a of attachments) {
    const chip = el('span', 'chip');
    chip.append(icon('file', 12), el('span', '', a.label));
    const rm = el('button', 'chip-x');
    rm.append(icon('x', 10));
    rm.addEventListener('click', () => {
      attachments = attachments.filter((x) => x.id !== a.id);
      renderChips();
    });
    chip.append(rm);
    nodes.push(chip);
  }
  images.forEach((img, idx) => {
    const chip = el('span', 'chip image');
    const thumb = el('img');
    thumb.src = 'data:' + img.mediaType + ';base64,' + img.data;
    const rm = el('button', 'chip-x');
    rm.append(icon('x', 10));
    rm.addEventListener('click', () => {
      images.splice(idx, 1);
      renderChips();
    });
    chip.append(thumb, el('span', '', img.name ?? 'image'), rm);
    nodes.push(chip);
  });
  chipsEl.replaceChildren(...nodes);
  chipsEl.classList.toggle('hidden', nodes.length === 0);
}

function modelPicker(
  options: { value: string; label: string }[],
  value: string,
  onChange: (v: string) => void,
): HTMLButtonElement {
  const btn = el('button', 'select model-btn');
  btn.title = t('model');
  btn.dataset.menuAnchor = '1';
  btn.append(el('span', 'model-label', options.find((o) => o.value === value)?.label ?? value), icon('chevron', 10));
  btn.addEventListener('click', () => {
    if (openMenu) {
      closeMenu();
      return;
    }
    const menu = el('div', 'menu model-menu');
    const search = el('input', 'model-search');
    search.placeholder = t('searchModels');
    const list = el('div', 'model-list');
    menu.append(search, list);
    let shown: { value: string; label: string }[] = [];
    let index = 0;
    const pick = (v: string): void => {
      closeMenu();
      onChange(v);
    };
    const paint = (): void => {
      const q = search.value.trim().toLowerCase();
      shown = options.filter((o) => !q || o.label.toLowerCase().includes(q) || o.value.toLowerCase().includes(q));
      const rows = shown.map((o, i) => {
        const row = el('div', 'menu-item' + (i === index ? ' hover' : ''));
        row.append(el('span', 'menu-check', o.value === value ? '✓' : ''), el('span', 'menu-label', o.label));
        if (o.value && o.value !== o.label) row.append(el('span', 'model-id', o.value));
        row.addEventListener('click', () => pick(o.value));
        row.addEventListener('mouseenter', () => {
          index = i;
          list.querySelector('.hover')?.classList.remove('hover');
          row.classList.add('hover');
        });
        return row;
      });
      if (q && shown.length === 0) {
        const row = el('div', 'menu-item', t('useModelId').replace('{id}', search.value.trim()));
        row.addEventListener('click', () => pick(search.value.trim()));
        rows.push(row);
      }
      list.replaceChildren(...rows);
      list.querySelector('.hover')?.scrollIntoView({ block: 'nearest' });
    };
    search.addEventListener('input', () => {
      index = 0;
      paint();
    });
    search.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        const n = list.children.length;
        if (n) index = (index + (e.key === 'ArrowDown' ? 1 : n - 1)) % n;
        paint();
      } else if (e.key === 'Enter') {
        e.preventDefault();
        const typed = search.value.trim();
        if (index < shown.length) pick(shown[index].value);
        else if (typed) pick(typed);
      } else if (e.key === 'Escape') {
        closeMenu();
        input.focus();
      }
    });
    document.body.append(menu);
    const rect = btn.getBoundingClientRect();
    const width = Math.min(300, window.innerWidth - 8);
    menu.style.width = width + 'px';
    menu.style.left = Math.max(4, Math.min(rect.left, window.innerWidth - width - 4)) + 'px';
    const room = rect.top - 8;
    menu.style.bottom = window.innerHeight - rect.top + 4 + 'px';
    list.style.maxHeight = Math.max(120, Math.min(320, room - 50)) + 'px';
    openMenu = menu;
    index = Math.max(0, options.findIndex((o) => o.value === value));
    paint();
    search.focus();
  });
  return btn;
}

function select(options: { value: string; label: string }[], value: string, title: string, onChange: (v: string) => void): HTMLSelectElement {
  const sel = el('select', 'select');
  sel.title = title;
  for (const o of options) {
    const opt = el('option', '', o.label);
    opt.value = o.value;
    sel.append(opt);
  }
  sel.value = value;
  sel.addEventListener('change', () => onChange(sel.value));
  return sel;
}

function patchSettings(patch: Partial<SessionInfo['settings']>): void {
  const s = active();
  if (s) {
    Object.assign(s.settings, patch);
    post({ type: 'setSettings', sessionId: s.id, patch });
  } else {
    if (state?.defaults) Object.assign(state.defaults, patch);
    post({ type: 'setSettings', patch });
  }
  renderBar();
}

function renderBar(): void {
  const s = active();
  const settings = s?.settings ?? state?.defaults;
  const models = state?.models ?? [];
  const nodes: HTMLElement[] = [];

  const attach = iconButton('clip', t('attach'), () => {
    input.focus();
    insertAtCaret('@');
    onInput();
  });
  nodes.push(attach);

  if (settings) {
    const modelOptions = [{ value: '', label: t('defaultModel') }, ...models.map((m) => ({ value: m.id, label: m.name }))];
    if (settings.modelId && !models.some((m) => m.id === settings.modelId)) modelOptions.push({ value: settings.modelId, label: settings.modelId });
    nodes.push(
      modelPicker(modelOptions, settings.modelId, (id) => {
        const m = models.find((x) => x.id === id);
        const patch: Partial<SessionInfo['settings']> = { modelId: id };
        if (!id || (m && m.efforts.length === 0)) {
          patch.reasoningEffort = '';
        } else if (m && m.efforts.length > 0) {
          patch.reasoningEffort =
            settings.reasoningEffort && m.efforts.includes(settings.reasoningEffort)
              ? settings.reasoningEffort
              : m.defaultEffort ?? m.efforts[0] ?? '';
        }
        patchSettings(patch);
      }),
    );
    const current = models.find((m) => m.id === settings.modelId);
    if (current && current.efforts.length > 1) {
      nodes.push(select(current.efforts.map((e) => ({ value: e, label: e })), settings.reasoningEffort || current.defaultEffort || '', t('effort'), (v) => patchSettings({ reasoningEffort: v })));
    }
    nodes.push(select(APPROVALS.map((a) => ({ value: a, label: t(('approval.' + a) as Key) })), settings.approval, t('approval'), (v) => patchSettings({ approval: v as Approval })));
  }

  nodes.push(el('div', 'spacer'));
  if (s?.context && s.context.limit > 0) {
    const pct = Math.min(100, Math.round((s.context.used / s.context.limit) * 100));
    const meter = el('span', 'meter' + (pct > 80 ? ' warn' : ''), pct + '%');
    meter.title = pct + '% ' + t('contextLeft') + ' (' + s.context.used.toLocaleString() + ' / ' + s.context.limit.toLocaleString() + ')';
    nodes.push(meter);
  }
  const running = !!s && (s.status === 'running' || s.status === 'waiting');
  const send = el('button', 'send-btn' + (running ? ' stop' : ''));
  send.title = running ? t('stop') : t('send');
  send.append(icon(running ? 'stop' : 'send', 14));
  send.addEventListener('click', () => (running ? stopTurn() : submit()));
  nodes.push(send);
  bar.replaceChildren(...nodes);
}

function stopTurn(): void {
  if (activeId) post({ type: 'stop', sessionId: activeId });
}

function insertAtCaret(text: string): void {
  const start = input.selectionStart;
  input.setRangeText(text, start, input.selectionEnd, 'end');
}

function submit(mode: 'steer' | 'queue' = 'steer'): void {
  const text = input.value.trim();
  if (!text && attachments.length === 0 && images.length === 0) return;
  if (text.startsWith('/') && runSlash(text)) return;
  const payload = { text, attachments, images };
  const s = active();
  if (!s) {
    pendingSend = payload;
    post({ type: 'newSession' });
    clearComposer();
    return;
  }
  sendTo(s.id, payload, mode);
  const hist = sentHistory.get(s.id) ?? [];
  if (text) hist.push(text);
  sentHistory.set(s.id, hist.slice(-50));
  clearComposer();
  stick = true;
}

function sendTo(sessionId: string, p: { text: string; attachments: Attachment[]; images: ImageInput[] }, mode?: 'steer' | 'queue'): void {
  post({ type: 'send', sessionId, text: p.text, attachments: p.attachments, images: p.images, withContext: !!state?.includeEditorContext && ctxEnabled && !!editorCtx, ...(mode ? { mode } : {}) });
}

function clearComposer(): void {
  input.value = '';
  attachments = [];
  images = [];
  if (composerFor) drafts.delete(composerFor);
  historyCursor = -1;
  autosize();
  renderChips();
  closePopup();
}

function runSlash(text: string): boolean {
  const cmd = text.slice(1).split(/\s+/)[0];
  const s = active();
  switch (cmd) {
    case 'new':
      post({ type: 'newSession', projectId: s ? projectForCwd(s.cwd) : undefined });
      break;
    case 'plan':
      if (s) {
        if (s.settings.approval === 'plan') patchSettings({ approval: planBackup ?? state?.defaults.approval ?? 'low' });
        else {
          planBackup = s.settings.approval;
          patchSettings({ approval: 'plan' });
        }
      }
      break;
    case 'compact':
      if (s) post({ type: 'compact', sessionId: s.id });
      break;
    case 'rename':
      if (s) post({ type: 'renameSession', id: s.id });
      break;
    case 'history':
      toggleHistory();
      break;
    case 'stop':
      stopTurn();
      break;
    default:
      return false;
  }
  clearComposer();
  return true;
}

// ----- popups (slash + @ mentions) -----

function closePopup(): void {
  popup = undefined;
  popupEl.classList.add('hidden');
}

function renderPopup(): void {
  if (!popup || popup.items.length === 0) {
    if (popup?.kind === 'file') {
      popupEl.replaceChildren(el('div', 'popup-empty', t('noFiles')));
      popupEl.classList.remove('hidden');
    } else closePopup();
    return;
  }
  popupEl.replaceChildren(
    ...popup.items.map((item, i) => {
      const row = el('div', 'popup-item' + (i === popup!.index ? ' selected' : ''));
      row.append(el('span', 'popup-label', item.label));
      if (item.detail) row.append(el('span', 'popup-detail', item.detail));
      row.addEventListener('mousedown', (e) => {
        e.preventDefault();
        item.run();
      });
      return row;
    }),
  );
  popupEl.classList.remove('hidden');
  popupEl.querySelector('.selected')?.scrollIntoView({ block: 'nearest' });
}

function onInput(): void {
  autosize();
  saveDraft();
  const caret = input.selectionStart;
  const before = input.value.slice(0, caret);
  const slash = /^\/(\w*)$/.exec(before);
  if (slash) {
    const items = SLASH.filter((s) => s.cmd.startsWith(slash[1])).map((s) => ({
      label: '/' + s.cmd,
      detail: t(s.key),
      run: () => {
        input.value = '/' + s.cmd;
        submit();
      },
    }));
    popup = { kind: 'slash', items, index: 0 };
    renderPopup();
    return;
  }
  const mention = /(?:^|\s)@([^\s@]*)$/.exec(before);
  if (mention && activeId) {
    const reqId = ++fileReq;
    popup = { kind: 'file', items: [], index: 0 };
    post({ type: 'searchFiles', reqId, sessionId: activeId, query: mention[1] });
    return;
  }
  closePopup();
}

function applyFiles(reqId: number, files: { path: string; relative: string }[]): void {
  if (reqId !== fileReq || !popup || popup.kind !== 'file') return;
  popup.items = files.map((f) => ({
    label: basename(f.relative),
    detail: f.relative,
    run: () => {
      const caret = input.selectionStart;
      const before = input.value.slice(0, caret).replace(/@[^\s@]*$/, '');
      input.value = before + input.value.slice(caret);
      input.setSelectionRange(before.length, before.length);
      if (!attachments.some((a) => a.path === f.path)) attachments.push({ id: uid(), label: f.relative, path: f.path });
      closePopup();
      renderChips();
      autosize();
      saveDraft();
      input.focus();
    },
  }));
  popup.index = 0;
  renderPopup();
}

function uid(): string {
  return Math.random().toString(36).slice(2);
}

input.addEventListener('input', onInput);
input.addEventListener('keydown', (e) => {
  if (e.isComposing || e.keyCode === 229) return;
  if (popup && popup.items.length) {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const n = popup.items.length;
      popup.index = (popup.index + (e.key === 'ArrowDown' ? 1 : n - 1)) % n;
      renderPopup();
      return;
    }
    if (e.key === 'Enter' || e.key === 'Tab') {
      e.preventDefault();
      popup.items[popup.index].run();
      return;
    }
  }
  if (e.key === 'Escape') {
    if (popup) {
      closePopup();
      return;
    }
    const s = active();
    if (s && (s.status === 'running' || s.status === 'waiting')) stopTurn();
    return;
  }
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    submit(e.ctrlKey || e.metaKey ? 'queue' : 'steer');
    return;
  }
  if (e.key === 'ArrowUp' && input.value === '' && activeId) {
    const hist = sentHistory.get(activeId) ?? [];
    if (hist.length) {
      e.preventDefault();
      historyCursor = historyCursor < 0 ? hist.length - 1 : Math.max(0, historyCursor - 1);
      input.value = hist[historyCursor];
      autosize();
    }
  }
});

input.addEventListener('paste', (e) => {
  const files = Array.from(e.clipboardData?.files ?? []).filter((f) => f.type.startsWith('image/'));
  if (files.length) {
    e.preventDefault();
    void addImageFiles(files);
  }
});

async function addImageFiles(files: File[]): Promise<void> {
  for (const file of files) {
    if (images.length >= 5 || file.size > 5 * 1024 * 1024) continue;
    const data = await new Promise<string>((resolve) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result).split(',')[1] ?? '');
      reader.readAsDataURL(file);
    });
    images.push({ mediaType: file.type, data, name: file.name || 'image' });
  }
  renderChips();
  saveDraft();
}

const TEXT_LIMIT = 200 * 1024;

/** Files dragged in from the OS carry no path in a webview, so small text files are attached by content. */
async function addLocalFiles(files: File[]): Promise<void> {
  for (const file of files) {
    if (file.size > TEXT_LIMIT) continue;
    const text = await file.text();
    if (text.includes('\u0000')) continue; // binary
    const path = file.name || 'file';
    if (!attachments.some((a) => a.path === path && a.label === path)) attachments.push({ id: Math.random().toString(36).slice(2), label: path, path, text });
  }
  renderChips();
  saveDraft();
}

const dropOverlay = el('div', 'drop-overlay hidden', t('dropHint'));
document.body.append(dropOverlay);
let dragDepth = 0;
const hideDrop = (): void => {
  dragDepth = 0;
  dropOverlay.classList.add('hidden');
};
document.addEventListener('dragenter', (e) => {
  e.preventDefault();
  dragDepth++;
  dropOverlay.textContent = t('dropHint');
  dropOverlay.classList.remove('hidden');
});
document.addEventListener('dragleave', () => {
  dragDepth = Math.max(0, dragDepth - 1);
  if (!dragDepth) dropOverlay.classList.add('hidden');
});
document.addEventListener('dragover', (e) => {
  e.preventDefault();
  if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
});
document.addEventListener('drop', (e) => {
  e.preventDefault();
  hideDrop();
  const dt = e.dataTransfer;
  if (!dt) return;
  const files = Array.from(dt.files);
  const imageFiles = files.filter((f) => f.type.startsWith('image/'));
  if (imageFiles.length) void addImageFiles(imageFiles);
  const uris: string[] = [];
  try {
    const raw = dt.getData('resourceurls');
    if (raw) uris.push(...(JSON.parse(raw) as string[]));
  } catch {
    // Fall through to uri-list.
  }
  if (!uris.length) uris.push(...dt.getData('text/uri-list').split(/\r?\n/).filter((l) => l && !l.startsWith('#')));
  if (uris.length && activeId) post({ type: 'dropUris', sessionId: activeId, uris });
  else if (!uris.length) void addLocalFiles(files.filter((f) => !f.type.startsWith('image/')));
});
window.addEventListener('dragend', hideDrop);
window.addEventListener('blur', hideDrop);
// ----- host messages -----

function applyState(next: AppState): void {
  const prevShowThinking = state?.showThinking;
  const prevLanguage = state?.language;
  state = next;
  setLanguage(next.language);
  sessions = next.sessions;
  const changed = next.activeSessionId !== activeId;
  activeId = next.activeSessionId;
  if (!ctxInitialised) {
    ctxEnabled = next.includeEditorContext;
    ctxInitialised = true;
  }
  input.placeholder = t('placeholder');
  if (changed || composerFor !== activeId) {
    saveDraftFor(composerFor);
    loadDraft();
    rebuildMessages();
  } else if (
    (prevShowThinking !== undefined && prevShowThinking !== next.showThinking) ||
    (prevLanguage !== undefined && prevLanguage !== next.language)
  ) {
    rebuildMessages();
  }
  renderStage();
  renderBar();
  renderStatus();
  if (pendingSend && activeId) {
    const p = pendingSend;
    pendingSend = undefined;
    sendTo(activeId, p);
  }
}

function saveDraftFor(id: string | undefined): void {
  if (id) drafts.set(id, { text: input.value, attachments, images });
}

window.addEventListener('message', (event: MessageEvent<HostMessage>) => {
  const msg = event.data;
  switch (msg.type) {
    case 'state':
      applyState(msg.state);
      break;
    case 'session': {
      const idx = sessions.findIndex((s) => s.id === msg.session.id);
      if (idx >= 0) sessions[idx] = msg.session;
      else if (msg.session.open) sessions.push(msg.session);
      if (!msg.session.open && idx >= 0) sessions.splice(idx, 1);
      renderTop();
      if (msg.session.id === activeId) {
        renderBar();
        renderStatus();
      }
      break;
    }
    case 'sessionRemoved':
      sessions = sessions.filter((s) => s.id !== msg.id);
      transcripts.delete(msg.id);
      drafts.delete(msg.id);
      renderTop();
      break;
    case 'transcript':
      transcripts.set(msg.sessionId, msg.items);
      if (msg.sessionId === activeId) rebuildMessages();
      break;
    case 'items': {
      const list = transcripts.get(msg.sessionId);
      if (!list) break;
      for (const item of msg.items) {
        let at = -1;
        for (let i = list.length - 1; i >= 0; i--) {
          if (list[i].id === item.id) {
            at = i;
            break;
          }
        }
        if (at >= 0) list[at] = item;
        else list.push(item);
        if (msg.sessionId === activeId) renderItem(item);
      }
      if (msg.sessionId === activeId) scrollToEnd();
      break;
    }
    case 'history':
      history = msg.entries;
      if (historyOpen) {
        const list = historyEl.querySelector<HTMLElement>('.history-list');
        if (list) renderHistoryList(list);
      }
      break;
    case 'attach':
      if (!attachments.some((a) => a.path === msg.attachment.path && a.label === msg.attachment.label)) attachments.push(msg.attachment);
      renderChips();
      saveDraft();
      input.focus();
      break;
    case 'editorContext':
      editorCtx = msg.context;
      renderChips();
      break;
    case 'files':
      applyFiles(msg.reqId, msg.files);
      break;
    case 'focusComposer':
      input.focus();
      break;
  }
});

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && openMenu) closeMenu();
});

renderStage();
renderBar();
post({ type: 'ready' });
