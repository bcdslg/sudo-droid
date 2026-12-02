export function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = text;
  return node;
}

const ICONS: Record<string, string> = {
  terminal: '<path d="M2 3.5h12v9H2z"/><path d="m4.5 6 2 2-2 2M8 10h3.5"/>',
  edit: '<path d="M2.5 13.5h3L13 6l-3-3-7.5 7.5z"/><path d="m9 4 3 3"/>',
  create: '<path d="M4 1.5h5.5L12.5 4.5V14.5H4z"/><path d="M8 7v4M6 9h4"/>',
  file: '<path d="M4 1.5h5.5L12.5 4.5V14.5H4z"/><path d="M9 1.5v3.5h3.5"/>',
  search: '<circle cx="7" cy="7" r="4"/><path d="m10 10 3.5 3.5"/>',
  globe: '<circle cx="8" cy="8" r="6"/><path d="M2 8h12M8 2c2 2 2 10 0 12M8 2c-2 2-2 10 0 12"/>',
  list: '<path d="M3 4h2M3 8h2M3 12h2M7 4h6M7 8h6M7 12h6"/>',
  code: '<path d="m5.5 4-3.5 4 3.5 4M10.5 4l3.5 4-3.5 4"/>',
  agent: '<rect x="3" y="5" width="10" height="8" rx="2"/><path d="M8 2v3M6 9h.01M10 9h.01"/>',
  tool: '<path d="M10.5 2.5a3 3 0 0 0-3 4L2.5 11.5l2 2 5-5a3 3 0 0 0 4-3l-2 2-1.5-.5-.5-1.5z"/>',
  check: '<path d="m3 8.5 3 3 7-7"/>',
  x: '<path d="m4 4 8 8M12 4l-8 8"/>',
  plus: '<path d="M8 3v10M3 8h10"/>',
  history: '<path d="M2.5 8a5.5 5.5 0 1 0 1.8-4.1L2.5 5.5"/><path d="M2.5 2.5v3h3M8 5v3.2l2 1.3"/>',
  folder: '<path d="M1.5 4h4.5l1.5 1.5h7v7.5h-13z"/>',
  chevron: '<path d="m4 6 4 4 4-4"/>',
  clip: '<path d="m10.5 4.5-5 5a1.4 1.4 0 0 0 2 2l5-5a3 3 0 0 0-4.2-4.2l-5 5a4.6 4.6 0 0 0 6.5 6.5l4-4"/>',
  send: '<path d="M8 13V3M3.5 7.5 8 3l4.5 4.5"/>',
  stop: '<rect x="4" y="4" width="8" height="8" rx="1.5" fill="currentColor"/>',
  dots: '<path d="M3.5 8h.01M8 8h.01M12.5 8h.01"/>',
  eye: '<path d="M1.5 8S4 3.5 8 3.5 14.5 8 14.5 8 12 12.5 8 12.5 1.5 8 1.5 8z"/><circle cx="8" cy="8" r="2"/>',
  link: '<path d="M7 9a3 3 0 0 0 4 0l2-2a3 3 0 0 0-4-4l-1 1M9 7a3 3 0 0 0-4 0L3 9a3 3 0 0 0 4 4l1-1"/>',
};

export function icon(name: keyof typeof ICONS | string, size = 14): HTMLElement {
  const span = document.createElement('span');
  span.className = 'icon';
  span.innerHTML =
    '<svg width="' + size + '" height="' + size + '" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round">' +
    (ICONS[name] ?? ICONS.tool) +
    '</svg>';
  return span;
}

export function basename(p: string): string {
  const parts = p.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? p;
}

export function relativeTime(ts: number, lang: string): string {
  const diff = ts - Date.now();
  const rtf = new Intl.RelativeTimeFormat(lang, { numeric: 'auto', style: 'short' });
  const units: [Intl.RelativeTimeFormatUnit, number][] = [
    ['day', 86_400_000],
    ['hour', 3_600_000],
    ['minute', 60_000],
  ];
  for (const [unit, ms] of units) {
    if (Math.abs(diff) >= ms) return rtf.format(Math.round(diff / ms), unit);
  }
  return rtf.format(0, 'second');
}
