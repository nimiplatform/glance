export interface DashboardWidgetSnapshot {
  readonly title: string;
  readonly type: string;
  readonly items: readonly string[];
  readonly status?: 'ok' | 'partial' | 'error';
  readonly statusMessage?: string;
  readonly lastUpdated?: string;
  readonly lastChecked?: string;
}

export interface DashboardSnapshot {
  readonly pageTitle: string;
  readonly pageSlug: string;
  readonly capturedAtIso: string;
  readonly widgets: readonly DashboardWidgetSnapshot[];
}

export interface GlanceThemeTokens {
  readonly scheme: 'dark' | 'light';
  readonly background: string;
  readonly widgetBackground: string;
  readonly border: string;
  readonly primary: string;
  readonly textHighlight: string;
  readonly textParagraph: string;
  readonly textBase: string;
  readonly textSubdue: string;
  readonly separator: string;
}

const MAX_ITEMS_PER_WIDGET = 12;
const MAX_DIGEST_CHARS = 6500;

function cleanText(value: string | null | undefined): string {
  return (value ?? '').replace(/\s+/gu, ' ').trim();
}

function inferWidgetType(widgetEl: Element): string {
  for (const cls of Array.from(widgetEl.classList)) {
    if (cls.startsWith('widget-type-')) {
      return cls.slice('widget-type-'.length);
    }
  }
  return 'widget';
}

function extractWidgetTitle(widgetEl: Element, fallbackType: string): string {
  const activeGroupTitle = widgetEl.querySelector('.widget-header .widget-group-title-current');
  if (activeGroupTitle) {
    const text = cleanText(activeGroupTitle.textContent);
    if (text) return text;
  }
  const header = widgetEl.querySelector('.widget-header');
  if (header) {
    const text = cleanText(header.textContent);
    if (text) return text;
  }
  return fallbackType
    .split('-')
    .map((part) => (part ? part[0].toUpperCase() + part.slice(1) : ''))
    .join(' ');
}

function extractWidgetItems(widgetEl: Element, widgetType: string): string[] {
  const items: string[] = [];
  const seen = new Set<string>();
  const push = (raw: string): void => {
    const normalized = cleanText(raw);
    if (!normalized || seen.has(normalized) || items.length >= MAX_ITEMS_PER_WIDGET) {
      return;
    }
    seen.add(normalized);
    items.push(normalized.slice(0, 220));
  };

  // For group widgets, focus on the currently visible active tab panel.
  const activeGroupTab = widgetEl.querySelector('.widget-group-content-current');
  const scopeRoot = activeGroupTab ?? widgetEl.querySelector('.widget-content') ?? widgetEl;

  if (widgetType === 'clock') {
    const localTime = cleanText(scopeRoot.querySelector('[data-local-time]')?.textContent);
    if (localTime) push(`Local: ${localTime}`);
    for (const tz of Array.from(scopeRoot.querySelectorAll('[data-time-in-zone]'))) {
      const label = cleanText(tz.textContent);
      if (label) push(label);
    }
    return items;
  }

  if (widgetType === 'to-do' || scopeRoot.querySelector('.todo-item')) {
    for (const row of Array.from(scopeRoot.querySelectorAll('.todo-item'))) {
      const checkbox = row.querySelector('input[type="checkbox"]') as HTMLInputElement | null;
      const textarea = row.querySelector('textarea') as HTMLTextAreaElement | null;
      const taskText = cleanText(textarea?.value ?? row.textContent);
      if (taskText) {
        push(`${checkbox?.checked ? '[x]' : '[ ]'} ${taskText}`);
      }
    }
    if (items.length === 0) {
      push('No tasks added yet.');
    }
    return items;
  }

  if (widgetType === 'weather') {
    const location = cleanText(scopeRoot.querySelector('.weather-location, .size-h4')?.textContent);
    const temp = cleanText(scopeRoot.querySelector('.weather-current-column, .weather-temperature')?.textContent);
    const summary = cleanText(scopeRoot.textContent);
    if (location || temp) {
      push([location, temp].filter(Boolean).join(' — '));
    } else if (summary) {
      push(summary.slice(0, 200));
    }
    return items;
  }

  if (widgetType === 'markets' || widgetType === 'stocks') {
    for (const row of Array.from(scopeRoot.querySelectorAll('li, .market-item, tr'))) {
      const line = cleanText(row.textContent);
      if (line) push(line);
    }
    if (items.length > 0) return items;
  }

  if (widgetType === 'bookmarks') {
    for (const group of Array.from(scopeRoot.querySelectorAll('.bookmarks-group'))) {
      const groupTitle = cleanText(group.querySelector('.bookmarks-group-title')?.textContent);
      const links = Array.from(group.querySelectorAll('a'))
        .map((a) => cleanText(a.textContent))
        .filter(Boolean)
        .slice(0, 8);
      if (links.length > 0) {
        push(groupTitle ? `${groupTitle}: ${links.join(', ')}` : links.join(', '));
      }
    }
    if (items.length > 0) return items;
  }

  // Feed / forum / news / releases / videos / generic list widgets.
  const listItems = Array.from(scopeRoot.querySelectorAll('ul.list > li, .cards-grid > *, .card'));
  for (const li of listItems) {
    if (items.length >= MAX_ITEMS_PER_WIDGET) break;
    const primaryLink = li.querySelector('a.size-h4, a.title, a.color-highlight, a[href]');
    const title = cleanText(primaryLink?.textContent);
    const meta = cleanText(li.querySelector('.list-horizontal-text, .size-h5, .color-subdue')?.textContent);
    if (title) {
      push(meta && meta !== title ? `${title} (${meta})` : title);
    } else {
      const fallback = cleanText(li.textContent);
      if (fallback) push(fallback);
    }
  }

  if (items.length === 0) {
    const links = Array.from(scopeRoot.querySelectorAll('a[href]'));
    for (const a of links) {
      if (items.length >= MAX_ITEMS_PER_WIDGET) break;
      push(cleanText(a.textContent));
    }
  }

  if (items.length === 0) {
    const rawText = cleanText(scopeRoot.textContent);
    if (rawText) {
      push(rawText.slice(0, 220));
    }
  }

  return items;
}

function readWidgetTruthfulMetadata(widgetEl: Element): {
  readonly status?: 'ok' | 'partial' | 'error';
  readonly statusMessage?: string;
  readonly lastUpdated?: string;
  readonly lastChecked?: string;
} {
  const activeGroupTab = widgetEl.querySelector('.widget-group-content-current');
  const effectiveEl = activeGroupTab?.querySelector('.widget') ?? widgetEl;
  const scopeRoot = activeGroupTab ?? widgetEl.querySelector('.widget-content') ?? widgetEl;

  const lastUpdated = cleanText(effectiveEl.getAttribute('data-last-updated')) || undefined;
  const lastChecked = cleanText(effectiveEl.getAttribute('data-last-checked')) || undefined;

  const errorBanner = scopeRoot.querySelector('[data-widget-status="error"]');
  if (errorBanner) {
    return {
      status: 'error',
      statusMessage: cleanText(errorBanner.textContent) || 'Source unreachable',
      lastUpdated,
      lastChecked,
    };
  }

  const noticeBanner = scopeRoot.querySelector('[data-widget-status="notice"]');
  if (noticeBanner) {
    return {
      status: 'partial',
      statusMessage: cleanText(noticeBanner.textContent) || 'Partial data retrieved',
      lastUpdated,
      lastChecked,
    };
  }

  const errorHeader = scopeRoot.querySelector('.widget-error-header');
  if (errorHeader) {
    const errorDetail = cleanText(scopeRoot.querySelector('p.break-all')?.textContent)
      || cleanText(scopeRoot.textContent);
    return {
      status: 'error',
      statusMessage: errorDetail || 'Source unreachable',
      lastUpdated,
      lastChecked,
    };
  }

  return {
    ...(lastUpdated || lastChecked ? { status: 'ok' as const } : {}),
    lastUpdated,
    lastChecked,
  };
}

export function readDashboardSnapshotFromDocument(doc: Document | null | undefined): DashboardSnapshot {
  const capturedAtIso = new Date().toISOString();
  if (!doc) {
    return {
      pageTitle: 'Home',
      pageSlug: 'home',
      capturedAtIso,
      widgets: [],
    };
  }

  const pageTitle = cleanText(
    doc.querySelector('.nav-item-current')?.textContent
    ?? doc.querySelector('#page > h1')?.textContent
    ?? doc.title,
  ) || 'Home';

  const pathname = doc.location?.pathname ?? '';
  const slugMatch = pathname.match(/\/__glance\/([^/?#]+)/u);
  const pageSlug = slugMatch?.[1] || pageTitle.toLowerCase().replace(/[^a-z0-9]+/gu, '-') || 'home';

  const pageRoot = doc.getElementById('page-content') ?? doc.getElementById('page') ?? doc.body;
  const widgetEls = Array.from(pageRoot?.querySelectorAll('.widget') ?? []);

  const widgets: DashboardWidgetSnapshot[] = [];
  for (const widgetEl of widgetEls) {
    // Skip nested child widgets that sit inside a .widget-type-group container;
    // the outer group widget extracts its active tab cleanly.
    if (widgetEl.parentElement?.closest('.widget-type-group')) {
      continue;
    }
    const type = inferWidgetType(widgetEl);
    if (type === 'search') {
      continue;
    }
    const title = extractWidgetTitle(widgetEl, type);
    const items = extractWidgetItems(widgetEl, type);
    const meta = readWidgetTruthfulMetadata(widgetEl);
    if (items.length > 0 || meta.status === 'error' || meta.status === 'partial') {
      widgets.push({
        title,
        type,
        items,
        ...(meta.status ? { status: meta.status } : {}),
        ...(meta.statusMessage ? { statusMessage: meta.statusMessage } : {}),
        ...(meta.lastUpdated ? { lastUpdated: meta.lastUpdated } : {}),
        ...(meta.lastChecked ? { lastChecked: meta.lastChecked } : {}),
      });
    }
  }

  return {
    pageTitle,
    pageSlug,
    capturedAtIso,
    widgets,
  };
}

export function formatDashboardDigest(snapshot: DashboardSnapshot): string {
  const lines: string[] = [
    `Dashboard Page: ${snapshot.pageTitle} (${snapshot.pageSlug})`,
    `Captured: ${snapshot.capturedAtIso}`,
    '',
  ];

  if (snapshot.widgets.length === 0) {
    lines.push('No loaded widget items were detected yet (widgets may still be loading or offline).');
    return lines.join('\n');
  }

  for (const widget of snapshot.widgets) {
    lines.push(`## ${widget.title} [${widget.type}]`);
    if (widget.status === 'error' && widget.statusMessage) {
      lines.push(`Status: UNREACHABLE/ERROR — ${widget.statusMessage}`);
    } else if (widget.status === 'partial' && widget.statusMessage) {
      lines.push(`Status: PARTIAL — ${widget.statusMessage}`);
    }
    if (widget.lastUpdated || widget.lastChecked) {
      const tsParts = [
        widget.lastUpdated ? `last_updated=${widget.lastUpdated}` : '',
        widget.lastChecked ? `last_checked=${widget.lastChecked}` : '',
      ].filter(Boolean);
      if (tsParts.length > 0) {
        lines.push(`Timestamp: ${tsParts.join(', ')}`);
      }
    }
    for (const item of widget.items) {
      lines.push(`- ${item}`);
    }
    lines.push('');
    if (lines.join('\n').length >= MAX_DIGEST_CHARS) {
      break;
    }
  }

  const full = lines.join('\n').trim();
  return full.length > MAX_DIGEST_CHARS ? `${full.slice(0, MAX_DIGEST_CHARS)}\n…` : full;
}

export const DEFAULT_GLANCE_THEME_TOKENS: GlanceThemeTokens = {
  scheme: 'dark',
  background: '#151519',
  widgetBackground: '#19191f',
  border: '#272730',
  primary: '#d8b76e',
  textHighlight: '#d8d8e0',
  textParagraph: '#b8b8c4',
  textBase: '#9595a3',
  textSubdue: '#676775',
  separator: '#25252e',
};

export function readThemeTokensFromDocument(doc: Document | null | undefined): GlanceThemeTokens {
  if (!doc || !doc.documentElement || typeof doc.defaultView?.getComputedStyle !== 'function') {
    return DEFAULT_GLANCE_THEME_TOKENS;
  }

  const root = doc.documentElement;
  const computed = doc.defaultView.getComputedStyle(root);
  const pick = (varName: string, fallback: string): string => {
    const val = computed.getPropertyValue(varName).trim();
    return val || fallback;
  };

  const schemeAttr = root.getAttribute('data-scheme');
  const scheme: 'dark' | 'light' = schemeAttr === 'light' ? 'light' : 'dark';

  return {
    scheme,
    background: pick('--color-background', DEFAULT_GLANCE_THEME_TOKENS.background),
    widgetBackground: pick('--color-widget-background', DEFAULT_GLANCE_THEME_TOKENS.widgetBackground),
    border: pick('--color-widget-content-border', DEFAULT_GLANCE_THEME_TOKENS.border),
    primary: pick('--color-primary', DEFAULT_GLANCE_THEME_TOKENS.primary),
    textHighlight: pick('--color-text-highlight', DEFAULT_GLANCE_THEME_TOKENS.textHighlight),
    textParagraph: pick('--color-text-paragraph', DEFAULT_GLANCE_THEME_TOKENS.textParagraph),
    textBase: pick('--color-text-base', DEFAULT_GLANCE_THEME_TOKENS.textBase),
    textSubdue: pick('--color-text-subdue', DEFAULT_GLANCE_THEME_TOKENS.textSubdue),
    separator: pick('--color-separator', DEFAULT_GLANCE_THEME_TOKENS.separator),
  };
}
