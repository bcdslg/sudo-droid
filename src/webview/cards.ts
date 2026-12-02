import type { Item, PermissionBlock } from '../shared';
import { diffLines, diffStats, trimContext } from './diff';
import { basename, el, icon } from './dom';
import { t, type Key } from './i18n';
import { renderMarkdown } from './markdown';

type ToolItem = Extract<Item, { kind: 'tool' }>;
type PermissionItem = Extract<Item, { kind: 'permission' }>;
type AskItem = Extract<Item, { kind: 'ask' }>;

export interface CardActions {
  openFile(path: string, line?: number): void;
  answerPermission(requestId: string, value: string): void;
  answerAsk(requestId: string, answers: { index: number; question: string; answer: string }[] | 'cancelled'): void;
}

const MAX_PREVIEW_LINES = 80;

function str(value: unknown): string {
  return typeof value === 'string' ? value : value == null ? '' : JSON.stringify(value);
}

function pre(text: string, cls = ''): HTMLElement {
  const node = el('pre', 'plain ' + cls);
  node.textContent = text || t('empty');
  return node;
}

function limitLines(text: string): string {
  const lines = text.split('\n');
  return lines.length > MAX_PREVIEW_LINES ? lines.slice(0, MAX_PREVIEW_LINES).join('\n') + '\n… (' + (lines.length - MAX_PREVIEW_LINES) + ' more lines)' : text;
}

function fileLink(path: string, actions: CardActions): HTMLElement {
  const link = el('a', 'file-ref', basename(path));
  link.title = path;
  link.addEventListener('click', (e) => {
    e.stopPropagation();
    actions.openFile(path);
  });
  return link;
}

export function renderDiff(oldText: string, newText: string): HTMLElement {
  const lines = diffLines(oldText, newText);
  const box = el('div', 'diff');
  for (const l of trimContext(lines)) {
    if (l.kind === 'gap') {
      box.append(el('div', 'diff-gap', '⋯ ' + l.count));
      continue;
    }
    const row = el('div', 'diff-line diff-' + l.kind);
    row.append(el('span', 'diff-sign', l.kind === 'add' ? '+' : l.kind === 'del' ? '−' : ' '), el('span', 'diff-text', l.text || ' '));
    box.append(row);
  }
  return box;
}

function patchView(patch: string): HTMLElement {
  const box = el('div', 'diff');
  for (const line of limitLines(patch).split('\n')) {
    const kind = line.startsWith('+') && !line.startsWith('+++') ? 'add' : line.startsWith('-') && !line.startsWith('---') ? 'del' : 'ctx';
    const row = el('div', 'diff-line diff-' + kind);
    row.append(el('span', 'diff-text', line || ' '));
    box.append(row);
  }
  return box;
}

interface Summary {
  icon: string;
  name: string;
  detail: string;
  path?: string;
  meta?: string;
}

function summarize(item: ToolItem, childCount: number): Summary {
  const i = (item.input && typeof item.input === 'object' ? item.input : {}) as Record<string, unknown>;
  switch (item.name) {
    case 'Execute':
      return { icon: 'terminal', name: 'Run', detail: str(i.command) || str(i.summary) };
    case 'Create':
      return { icon: 'create', name: 'Create', detail: basename(str(i.file_path)), path: str(i.file_path) };
    case 'Edit':
    case 'MultiEdit': {
      const lines = diffStats(diffLines(str(i.old_str), str(i.new_str)));
      return { icon: 'edit', name: 'Edit', detail: basename(str(i.file_path)), path: str(i.file_path), meta: '+' + lines.added + ' −' + lines.removed };
    }
    case 'ApplyPatch':
      return { icon: 'edit', name: 'Patch', detail: str(i.input).split('\n').find((l) => l.startsWith('***') && l.includes(':'))?.replace(/^\*+\s*\w+ File:\s*/, '') ?? '' };
    case 'Read':
      return { icon: 'file', name: 'Read', detail: basename(str(i.file_path)), path: str(i.file_path) };
    case 'LS':
      return { icon: 'folder', name: 'List', detail: str(i.directory_path) };
    case 'Glob':
      return { icon: 'search', name: 'Find files', detail: str(i.patterns) };
    case 'Grep':
      return { icon: 'search', name: 'Search', detail: str(i.pattern) };
    case 'WebSearch':
      return { icon: 'globe', name: 'Web search', detail: str(i.query) };
    case 'FetchUrl':
      return { icon: 'globe', name: 'Fetch', detail: str(i.url) };
    case 'TodoWrite':
      return { icon: 'list', name: 'Todos', detail: '' };
    case 'Script':
      return { icon: 'code', name: 'Script', detail: childCount ? plural(childCount, 'stepOne', 'stepsMany') : '' };
    case 'Task':
      return { icon: 'agent', name: 'Subagent', detail: str(i.description) };
    default: {
      const first = Object.values(i).find((v) => typeof v === 'string') as string | undefined;
      return { icon: 'tool', name: item.name, detail: first ? first.slice(0, 120) : '' };
    }
  }
}

type ChangesItem = Extract<Item, { kind: 'changes' }>;

export function renderChanges(item: ChangesItem, actions: CardActions): HTMLElement {
  const card = el('div', 'changes');
  const added = item.files.reduce((n, f) => n + f.added, 0);
  const removed = item.files.reduce((n, f) => n + f.removed, 0);
  const head = el('div', 'changes-head');
  head.append(
    icon('edit', 14),
    el('span', 'changes-title', item.files.length === 1 ? t('fileChanged') : t('filesChanged').replace('{n}', String(item.files.length))),
    el('span', 'stat add', '+' + added),
    el('span', 'stat del', '−' + removed),
  );
  card.append(head);
  for (const file of item.files) {
    const row = el('div', 'changes-file');
    const line = el('div', 'changes-row');
    const slash = file.rel.lastIndexOf('/');
    const name = el('a', 'file-ref changes-name', slash >= 0 ? file.rel.slice(slash + 1) : file.rel);
    name.title = t('openFile') + ': ' + file.path;
    name.addEventListener('click', (e) => {
      e.stopPropagation();
      actions.openFile(file.path);
    });
    line.append(icon('chevron', 11), name);
    if (slash >= 0) line.append(el('span', 'changes-dir', file.rel.slice(0, slash)));
    if (file.status !== 'modified') line.append(el('span', 'changes-badge ' + file.status, t(file.status === 'created' ? 'fileCreated' : 'fileDeleted')));
    line.append(el('span', 'spacer'), el('span', 'stat add', '+' + file.added), el('span', 'stat del', '−' + file.removed));
    const body = el('div', 'changes-body');
    line.addEventListener('click', () => {
      row.classList.toggle('open');
      if (row.classList.contains('open') && !body.hasChildNodes()) {
        for (const edit of file.edits) {
          if (edit.patch !== undefined) body.append(patchView(edit.patch));
          else if (edit.content !== undefined) body.append(renderDiff('', edit.content));
          else body.append(renderDiff(edit.oldText ?? '', edit.newText ?? ''));
        }
      }
    });
    row.append(line, body);
    card.append(row);
  }
  return card;
}

function todoView(raw: string): HTMLElement {
  const list = el('ul', 'todos');
  for (const line of raw.split('\n')) {
    const m = /^\s*\d+\.\s*\[(\w+)\]\s*(.*)$/.exec(line);
    if (!m) continue;
    const li = el('li', 'todo todo-' + m[1]);
    li.append(el('span', 'todo-mark', m[1] === 'completed' ? '✓' : m[1] === 'in_progress' ? '●' : '○'), el('span', '', m[2]));
    list.append(li);
  }
  return list;
}

function buildBody(item: ToolItem): HTMLElement {
  const body = el('div', 'tool-body');
  const i = (item.input && typeof item.input === 'object' ? item.input : {}) as Record<string, unknown>;
  let showedOutput = false;
  switch (item.name) {
    case 'Execute':
      body.append(pre('$ ' + str(i.command), 'cmd'));
      break;
    case 'Create':
      body.append(pre(limitLines(str(i.content))));
      showedOutput = true;
      break;
    case 'Edit':
      body.append(renderDiff(str(i.old_str), str(i.new_str)));
      showedOutput = true;
      break;
    case 'ApplyPatch':
      body.append(patchView(str(i.input)));
      showedOutput = true;
      break;
    case 'Script':
      body.append(pre(str(i.script), 'cmd'));
      break;
    case 'TodoWrite':
      body.append(todoView(str(i.todos)));
      showedOutput = true;
      break;
    default:
      if (Object.keys(i).length) body.append(pre(JSON.stringify(i, null, 2)));
  }
  if (item.output && !showedOutput) body.append(pre(item.output, item.status === 'error' ? 'err' : ''));
  return body;
}

function plural(n: number, one: Key, many: Key): string {
  return (n === 1 ? t(one) : t(many)).replace('{n}', String(n));
}

export function createActivityGroup(): HTMLElement {
  const group = el('div', 'activity');
  const head = el('div', 'activity-head');
  head.addEventListener('click', () => group.classList.toggle('open'));
  group.append(head, el('div', 'activity-body'));
  return group;
}

export function activityBodyOf(group: HTMLElement): HTMLElement {
  return group.querySelector<HTMLElement>(':scope > .activity-body')!;
}

export function updateActivityGroup(
  group: HTMLElement,
  items: Item[],
  childCountOf: (id: string) => number,
): void {
  const tools = items.filter((it): it is ToolItem => it.kind === 'tool');
  const thinkings = items.filter((it): it is Extract<Item, { kind: 'thinking' }> => it.kind === 'thinking');
  const leafTools = tools.filter((it) => !(it.name === 'Script' && childCountOf(it.id) > 0));
  const running = tools.some((it) => it.status === 'running') || thinkings.some((it) => it.streaming);
  let errorCount = leafTools.filter((it) => it.status === 'error').length;
  if (errorCount === 0 && tools.some((it) => it.status === 'error')) errorCount = 1;

  const thinkingOnly = tools.length === 0 && thinkings.length > 0;
  group.classList.toggle('thinking-only', thinkingOnly);
  group.dataset.status = running ? 'running' : errorCount > 0 ? 'error' : 'done';

  let label = '';
  let detail = '';
  let useDotSep = false;
  let meta = '';
  let metaError = false;

  if (thinkingOnly) {
    label = t('thinking') + (running ? '…' : '');
  } else if (running) {
    label = t('activityWorking');
    const activeTool =
      [...leafTools].reverse().find((it) => it.status === 'running') ??
      [...tools].reverse().find((it) => it.status === 'running');
    if (activeTool) {
      const s = summarize(activeTool, childCountOf(activeTool.id));
      detail = s.detail ? s.name + ' ' + s.detail : s.name;
      useDotSep = true;
    } else if (thinkings.some((it) => it.streaming)) {
      detail = t('thinking') + '…';
      useDotSep = true;
    } else {
      label += '…';
    }
    if (leafTools.length > 1) meta = plural(leafTools.length, 'stepOne', 'stepsMany');
  } else if (leafTools.length === 1) {
    const s = summarize(leafTools[0], childCountOf(leafTools[0].id));
    label = s.name;
    detail = s.detail;
    if (errorCount > 0) {
      meta = t('activityFailed').replace('{n}', String(errorCount));
      metaError = true;
    }
  } else if (leafTools.length > 1) {
    let reads = 0;
    let searches = 0;
    let edits = 0;
    let commands = 0;
    let others = 0;
    for (const tool of leafTools) {
      switch (tool.name) {
        case 'Read':
        case 'LS':
          reads++;
          break;
        case 'Grep':
        case 'Glob':
        case 'WebSearch':
        case 'FetchUrl':
          searches++;
          break;
        case 'Edit':
        case 'MultiEdit':
        case 'Create':
        case 'ApplyPatch':
          edits++;
          break;
        case 'Execute':
          commands++;
          break;
        default:
          others++;
          break;
      }
    }
    const sep = t('activityListSep');
    if (edits === 0 && commands === 0 && others === 0) {
      if (reads > 0) {
        label = t('activityExplored');
        const parts = [plural(reads, 'activityFileOne', 'activityFilesMany')];
        if (searches > 0) parts.push(plural(searches, 'activitySearchOne', 'activitySearchesMany'));
        detail = parts.join(sep);
      } else {
        label = plural(searches, 'activitySearchOne', 'activitySearchesMany');
      }
    } else {
      label = plural(leafTools.length, 'stepOne', 'stepsMany');
      const parts: string[] = [];
      if (reads > 0) parts.push(plural(reads, 'activityReadOne', 'activityReadsMany'));
      if (searches > 0) parts.push(plural(searches, 'activitySearchOne', 'activitySearchesMany'));
      if (edits > 0) parts.push(plural(edits, 'activityEditOne', 'activityEditsMany'));
      if (commands > 0) parts.push(plural(commands, 'activityCommandOne', 'activityCommandsMany'));
      if (others > 0) parts.push(plural(others, 'activityActionOne', 'activityActionsMany'));
      detail = parts.join(sep);
      useDotSep = true;
    }
    if (errorCount > 0) {
      meta = t('activityFailed').replace('{n}', String(errorCount));
      metaError = true;
    }
  } else {
    label = t('activityWorking');
  }

  const head = group.querySelector<HTMLElement>(':scope > .activity-head')!;
  const nodes: HTMLElement[] = [icon('chevron', 12)];
  if (running) nodes.push(el('span', 'activity-dot running'));
  else if (errorCount > 0) nodes.push(el('span', 'activity-dot error'));
  nodes.push(el('span', 'activity-label', label));
  if (detail) {
    if (useDotSep) nodes.push(el('span', 'activity-sep', '·'));
    nodes.push(el('span', 'activity-detail', detail));
  }
  if (meta) nodes.push(el('span', 'activity-meta' + (metaError ? ' error' : ''), meta));
  head.replaceChildren(...nodes);
}

export function createToolCard(): HTMLElement {
  const card = el('div', 'tool');
  const head = el('div', 'tool-head');
  head.addEventListener('click', () => card.classList.toggle('open'));
  card.append(head, el('div', 'tool-slot'), el('div', 'tool-children'));
  return card;
}

export function childrenOf(card: HTMLElement): HTMLElement {
  return card.querySelector<HTMLElement>(':scope > .tool-children')!;
}

export function updateToolCard(card: HTMLElement, item: ToolItem, childCount: number, actions: CardActions): void {
  const s = summarize(item, childCount);
  card.dataset.status = item.status;
  card.classList.toggle('is-script', item.name === 'Script');
  const head = card.querySelector<HTMLElement>(':scope > .tool-head')!;
  head.replaceChildren(icon(s.icon), el('span', 'tool-name', s.name));
  if (s.path) head.append(fileLink(s.path, actions));
  else if (s.detail) head.append(el('span', 'tool-detail', s.detail));
  if (s.meta) head.append(el('span', 'tool-meta', s.meta));
  head.append(el('span', 'tool-status'), icon('chevron', 12));
  const slot = card.querySelector<HTMLElement>(':scope > .tool-slot')!;
  slot.replaceChildren(buildBody(item));
}

function renderBlock(block: PermissionBlock, actions: CardActions): HTMLElement {
  const box = el('div', 'perm-block');
  switch (block.kind) {
    case 'exec': {
      box.append(pre('$ ' + block.command, 'cmd'));
      if (block.impact) box.append(el('span', 'badge impact-' + block.impact, block.impact));
      if (block.reason) box.append(el('div', 'muted', block.reason));
      break;
    }
    case 'create': {
      const head = el('div', 'perm-file');
      head.append(icon('create'), fileLink(block.path, actions));
      box.append(head, pre(limitLines(block.content)));
      break;
    }
    case 'edit': {
      const head = el('div', 'perm-file');
      head.append(icon('edit'), fileLink(block.path, actions));
      box.append(head);
      if (block.patch) box.append(patchView(block.patch));
      else if (block.oldText !== undefined || block.newText !== undefined) box.append(renderDiff(block.oldText ?? '', block.newText ?? ''));
      break;
    }
    case 'markdown': {
      if (block.title) box.append(el('div', 'perm-title', block.title));
      const md = el('div', 'md');
      renderMarkdown(block.text, md);
      box.append(md);
      break;
    }
    default:
      box.append(pre(block.text));
  }
  return box;
}

export function renderPermission(item: PermissionItem, actions: CardActions): HTMLElement {
  const card = el('div', 'perm');
  if (item.resolved) {
    const denied = item.resolved === 'cancel';
    card.classList.add('resolved', denied ? 'denied' : 'approved');
    const label = item.options.find((o) => o.value === item.resolved)?.label;
    card.append(icon(denied ? 'x' : 'check'), el('span', 'perm-result', (denied ? t('denied') : t('approved')) + (label && !denied ? ' · ' + label : '')));
    return card;
  }
  card.append(el('div', 'perm-head', t('approvalNeeded')));
  for (const block of item.blocks) card.append(renderBlock(block, actions));
  const buttons = el('div', 'perm-actions');
  item.options.forEach((option, idx) => {
    const btn = el('button', idx === 0 ? 'btn primary' : option.value === 'cancel' ? 'btn danger' : 'btn', option.label);
    btn.addEventListener('click', () => actions.answerPermission(item.requestId, option.value));
    buttons.append(btn);
  });
  card.append(buttons);
  return card;
}

export function renderAsk(item: AskItem, actions: CardActions): HTMLElement {
  const card = el('div', 'perm ask');
  if (item.answered) {
    card.classList.add('resolved');
    if (item.answered === 'cancelled') {
      card.append(icon('x'), el('span', 'perm-result', t('skip')));
    } else {
      card.append(icon('check'), el('span', 'perm-result', item.answered.map((a) => a.answer).join(' · ')));
    }
    return card;
  }
  card.append(el('div', 'perm-head', t('question')));
  const getters: (() => { index: number; question: string; answer: string })[] = [];
  for (const q of item.questions) {
    const block = el('div', 'ask-q');
    if (q.topic) block.append(el('div', 'ask-topic', q.topic));
    block.append(el('div', 'ask-text', q.question));
    const chosen = new Set<string>();
    const custom = el('input', 'ask-input');
    custom.type = 'text';
    custom.placeholder = t('other');
    const opts = el('div', 'ask-options');
    q.options.forEach((option, idx) => {
      const btn = el('button', 'chip-btn', option);
      if (q.descriptions?.[idx]) btn.title = q.descriptions[idx];
      btn.addEventListener('click', () => {
        if (!q.multiSelect) {
          chosen.clear();
          opts.querySelectorAll('.chip-btn').forEach((b) => b.classList.remove('selected'));
          custom.value = '';
        }
        if (chosen.has(option)) chosen.delete(option);
        else chosen.add(option);
        btn.classList.toggle('selected', chosen.has(option));
      });
      opts.append(btn);
    });
    custom.addEventListener('input', () => {
      if (!q.multiSelect && custom.value) {
        chosen.clear();
        opts.querySelectorAll('.chip-btn').forEach((b) => b.classList.remove('selected'));
      }
    });
    block.append(opts, custom);
    getters.push(() => ({
      index: q.index,
      question: q.question,
      answer: [...chosen, custom.value.trim()].filter(Boolean).join(', ') || q.options[0] || '',
    }));
    card.append(block);
  }
  const buttons = el('div', 'perm-actions');
  const submit = el('button', 'btn primary', t('submit'));
  submit.addEventListener('click', () => actions.answerAsk(item.requestId, getters.map((g) => g())));
  const skip = el('button', 'btn', t('skip'));
  skip.addEventListener('click', () => actions.answerAsk(item.requestId, 'cancelled'));
  buttons.append(submit, skip);
  card.append(buttons);
  return card;
}
