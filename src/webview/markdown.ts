import DOMPurify from 'dompurify';
import { marked } from 'marked';
import { t } from './i18n';

marked.setOptions({ gfm: true, breaks: false });

const PATH_LIKE = /^(?:[A-Za-z]:)?[\w@./\\-]*[\w-]\.[A-Za-z0-9]{1,8}(?::\d+(?::\d+)?)?$/;

export function renderMarkdown(source: string, into: HTMLElement): void {
  const html = marked.parse(source, { async: false }) as string;
  into.innerHTML = DOMPurify.sanitize(html, { USE_PROFILES: { html: true } });
  decorate(into);
}

function decorate(root: HTMLElement): void {
  for (const pre of Array.from(root.querySelectorAll('pre'))) {
    const code = pre.querySelector('code');
    const lang = /language-([\w+-]+)/.exec(code?.className ?? '')?.[1] ?? '';
    const wrap = document.createElement('div');
    wrap.className = 'codeblock';
    const head = document.createElement('div');
    head.className = 'codehead';
    const label = document.createElement('span');
    label.textContent = lang;
    const copy = document.createElement('button');
    copy.className = 'copy-btn';
    copy.textContent = t('copy');
    head.append(label, copy);
    pre.replaceWith(wrap);
    wrap.append(head, pre);
  }
  for (const code of Array.from(root.querySelectorAll('code'))) {
    if (code.closest('pre')) continue;
    const text = code.textContent ?? '';
    if (PATH_LIKE.test(text) && !text.includes('://')) {
      code.classList.add('file-link');
      code.title = text;
      code.dataset.path = text;
    }
  }
  for (const a of Array.from(root.querySelectorAll('a'))) {
    a.setAttribute('rel', 'noreferrer');
  }
}

export function parseFileRef(text: string): { path: string; line?: number } {
  const m = /^(.*?)(?::(\d+)(?::\d+)?)?$/.exec(text);
  return { path: m?.[1] ?? text, line: m?.[2] ? Number(m[2]) : undefined };
}
