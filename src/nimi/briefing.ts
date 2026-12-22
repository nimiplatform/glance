import {
  isNimiConnectionRequiredResult,
  requireNimiRuntime,
  type NimiRequireRuntimeBlockedResult,
} from '@nimiplatform/app-shell';
import type { NimiLocalAppTextMessage } from '@nimiplatform/sdk';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { formatDashboardDigest, type DashboardSnapshot } from './dashboard-reader.js';

export const BRIEFING_SLOT_ID = 'briefing';

export type GlanceAiMode = 'briefing' | 'yaml';

export interface ExtractedYamlCandidate {
  readonly yaml: string;
  readonly mode: 'full' | 'merged-widget';
}

export type GlanceAiRunResult =
  | {
      readonly status: 'completed';
      readonly text: string;
      readonly yamlCandidate: ExtractedYamlCandidate | null;
    }
  | {
      readonly status: 'canceled';
      readonly text: string;
    }
  | {
      readonly status: 'connection-required';
      readonly blocked: NimiRequireRuntimeBlockedResult;
    }
  | {
      readonly status: 'failed';
      readonly message: string;
      readonly text: string;
    };

const SMALL_COLUMN_WIDGET_TYPES = new Set([
  'clock',
  'calendar',
  'calendar-legacy',
  'to-do',
  'weather',
  'markets',
  'stocks',
  'bookmarks',
  'releases',
  'monitor',
  'server-stats',
  'dns-stats',
]);

export function buildDailyBriefingMessages(
  snapshot: DashboardSnapshot,
  focusPrompt = '',
): NimiLocalAppTextMessage[] {
  const digest = formatDashboardDigest(snapshot);
  const systemText = [
    'You are Glance AI Daily Briefing, a calm, high-signal executive editor embedded in a personal dashboard.',
    'Synthesize a concise, distraction-free daily briefing grounded strictly in the live Glance dashboard snapshot below.',
    'Rules:',
    '- Never invent headlines, prices, forecasts, or tasks not present in the snapshot.',
    '- Group related headlines into 2–4 crisp themes rather than repeating every link verbatim.',
    '- Include a brief "Today at a Glance" line if clock, weather, market movers, or open to-dos are present.',
    '- If some online widgets failed to load, are unreachable, or show stale cached data, state their actual status and timestamp truthfully without inventing missing items.',
    '- Keep formatting clean with short markdown headings and tight bullets (~180–280 words).',
    '',
    'Live Glance Dashboard Snapshot:',
    digest,
  ].join('\n');

  const userText = focusPrompt.trim()
    || `Give me a concise daily executive briefing from my "${snapshot.pageTitle}" Glance dashboard.`;

  return [
    { role: 'system', text: systemText },
    { role: 'user', text: userText },
  ];
}

export function buildYamlArchitectMessages(
  currentYaml: string,
  userRequest: string,
  activePageTitle = 'Home',
): NimiLocalAppTextMessage[] {
  const systemText = [
    'You are the Glance YAML Widget Architect.',
    'Update or extend the user\'s glance.yml configuration based on their natural-language request.',
    '',
    'Strict Glance v0.8 YAML Schema Rules:',
    '- Top-level keys: optional `theme:` (`presets:`), required `pages:` list.',
    '- Each page has `name:` (string), optional `width: slim | wide`, and `columns:` (1 to 3 items; slim pages allow at most 2).',
    '- Each column has `size: small | full` and `widgets:` list. Every page must have 1 or 2 `full` columns.',
    '- Valid widget `type` values ONLY: clock, calendar, to-do, bookmarks, search, rss, hacker-news, lobsters, weather, markets, reddit, videos, releases, monitor, repository, group, split-column, html, iframe, custom-api, server-stats, docker-containers, dns-stats, twitch-channels, twitch-top-games, change-detection.',
    '- Important exact spellings:',
    '  * To-do widget type is `to-do` (with hyphen), NOT `todo`.',
    '  * Clock widget: `type: clock`, `hour-format: 24h | 12h`, `timezones: [{ timezone: "Asia/Tokyo", label: "Tokyo" }]` (IANA TZ names).',
    '  * RSS widget: `type: rss`, `title: ...`, `limit: 10`, `collapse-after: 4`, `cache: 6h`, `feeds: [{ url: "https://...", title: "..." }]`.',
    '  * Weather widget: `type: weather`, `location: "Tokyo, Japan"`, `units: metric | imperial`, `hour-format: 24h | 12h`.',
    '  * Markets widget: `type: markets`, `markets: [{ symbol: "SPY", name: "S&P 500" }]`.',
    '  * Bookmarks widget: `type: bookmarks`, `groups: [{ title: "Tools", links: [{ title: "GitHub", url: "https://github.com/" }] }]`.',
    '- Preserve the user\'s existing pages, themes, and widgets unless asked to remove them.',
    `- Active page is "${activePageTitle}".`,
    '',
    'Response format:',
    'Write ONE short summary sentence, then output the COMPLETE valid updated glance.yml inside a single fenced ```yaml block.',
    '',
    'Current glance.yml:',
    '```yaml',
    currentYaml.trim(),
    '```',
  ].join('\n');

  return [
    { role: 'system', text: systemText },
    { role: 'user', text: userRequest.trim() },
  ];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizeWidgetObject(widget: Record<string, unknown>): Record<string, unknown> {
  if (widget['type'] === 'todo') {
    return { ...widget, type: 'to-do' };
  }
  return widget;
}

function normalizeParsedConfig(parsed: Record<string, unknown>): Record<string, unknown> {
  const pages = parsed['pages'];
  if (!Array.isArray(pages)) return parsed;
  for (const page of pages) {
    if (!isRecord(page) || !Array.isArray(page['columns'])) continue;
    for (const col of page['columns']) {
      if (!isRecord(col) || !Array.isArray(col['widgets'])) continue;
      col['widgets'] = col['widgets'].map((w) => (isRecord(w) ? normalizeWidgetObject(w) : w));
    }
  }
  return parsed;
}

function mergeWidgetsIntoConfig(
  currentYaml: string,
  widgetsToAdd: Record<string, unknown>[],
): string | null {
  try {
    const base = parseYaml(currentYaml) as unknown;
    if (!isRecord(base) || !Array.isArray(base['pages']) || base['pages'].length === 0) {
      return null;
    }
    const firstPage = base['pages'][0];
    if (!isRecord(firstPage) || !Array.isArray(firstPage['columns']) || firstPage['columns'].length === 0) {
      return null;
    }

    const columns = firstPage['columns'].filter(isRecord);
    if (columns.length === 0) return null;

    const smallCol = columns.find((c) => c['size'] === 'small') ?? columns[0];
    const fullCol = columns.find((c) => c['size'] === 'full') ?? columns[0];

    for (const rawWidget of widgetsToAdd) {
      const widget = normalizeWidgetObject(rawWidget);
      const widgetType = typeof widget['type'] === 'string' ? widget['type'] : '';
      const targetCol = SMALL_COLUMN_WIDGET_TYPES.has(widgetType) ? smallCol : fullCol;
      if (!Array.isArray(targetCol['widgets'])) {
        targetCol['widgets'] = [];
      }
      (targetCol['widgets'] as unknown[]).push(widget);
    }

    return stringifyYaml(base, { lineWidth: 120 });
  } catch {
    return null;
  }
}

export function extractYamlFromAiOutput(
  rawOutput: string,
  currentYaml: string,
): ExtractedYamlCandidate | null {
  const candidates: string[] = [];
  const fencedMatches = [...rawOutput.matchAll(/```(?:ya?ml)?\s*\r?\n([\s\S]*?)```/giu)];
  for (const match of fencedMatches) {
    const body = match[1]?.trim();
    if (body) candidates.push(body);
  }

  if (candidates.length === 0 && /(?:^|\n)pages:\s*\r?\n/u.test(rawOutput)) {
    const idx = rawOutput.search(/(?:^|\n)(?:theme:|pages:)/u);
    if (idx >= 0) {
      candidates.push(rawOutput.slice(idx).trim());
    }
  }

  for (const candidate of candidates) {
    try {
      const parsed = parseYaml(candidate) as unknown;
      if (isRecord(parsed) && Array.isArray(parsed['pages']) && parsed['pages'].length > 0) {
        const normalized = normalizeParsedConfig(parsed);
        const finalYaml = candidate.includes('type: todo')
          ? stringifyYaml(normalized, { lineWidth: 120 })
          : `${candidate}\n`;
        return { yaml: finalYaml, mode: 'full' };
      }
      if (isRecord(parsed) && typeof parsed['type'] === 'string') {
        const merged = mergeWidgetsIntoConfig(currentYaml, [parsed]);
        if (merged) {
          return { yaml: merged, mode: 'merged-widget' };
        }
      }
      if (
        Array.isArray(parsed)
        && parsed.length > 0
        && parsed.every((item) => isRecord(item) && typeof item['type'] === 'string')
      ) {
        const merged = mergeWidgetsIntoConfig(currentYaml, parsed as Record<string, unknown>[]);
        if (merged) {
          return { yaml: merged, mode: 'merged-widget' };
        }
      }
    } catch {
      // Try next fenced block.
    }
  }

  return null;
}

export interface RunGlanceAiStreamOptions {
  readonly mode: GlanceAiMode;
  readonly promptText: string;
  readonly dashboardSnapshot?: DashboardSnapshot;
  readonly currentYaml?: string;
  readonly signal?: AbortSignal;
  readonly onDelta?: (accumulatedText: string) => void;
  readonly requireRuntime?: typeof requireNimiRuntime;
}

export async function runGlanceAiStream(
  options: RunGlanceAiStreamOptions,
): Promise<GlanceAiRunResult> {
  const requireRuntime = options.requireRuntime ?? requireNimiRuntime;
  const featureName = options.mode === 'briefing'
    ? 'AI Daily Briefing'
    : 'YAML Widget Architect';

  const runtimeResult = await requireRuntime({
    feature: featureName,
    action: 'ai',
    slotId: BRIEFING_SLOT_ID,
  });

  if (isNimiConnectionRequiredResult(runtimeResult)) {
    return {
      status: 'connection-required',
      blocked: runtimeResult,
    };
  }

  if (!runtimeResult.ok) {
    return {
      status: 'failed',
      message: 'Nimi Runtime is unavailable.',
      text: '',
    };
  }

  const { scope } = runtimeResult;
  if (options.signal?.aborted || scope.signal.aborted) {
    return { status: 'canceled', text: '' };
  }

  const snapshot: DashboardSnapshot = options.dashboardSnapshot ?? {
    pageTitle: 'Home',
    pageSlug: 'home',
    capturedAtIso: new Date().toISOString(),
    widgets: [],
  };
  const currentYaml = options.currentYaml ?? '';

  const messages = options.mode === 'briefing'
    ? buildDailyBriefingMessages(snapshot, options.promptText)
    : buildYamlArchitectMessages(currentYaml, options.promptText, snapshot.pageTitle);

  const stream = await scope.client.ai.text.streamTurn({
    selection: { slotId: BRIEFING_SLOT_ID },
    messages,
    temperature: options.mode === 'briefing' ? 0.35 : 0.15,
    maxTokens: options.mode === 'briefing' ? 1400 : 2400,
  });

  if (options.signal?.aborted || scope.signal.aborted) {
    void Promise.resolve(stream.cancel()).catch(() => undefined);
    return { status: 'canceled', text: '' };
  }

  let accumulated = '';
  let canceled = false;

  const cancelStream = (): void => {
    if (canceled) return;
    canceled = true;
    void Promise.resolve(stream.cancel()).catch(() => undefined);
  };

  options.signal?.addEventListener('abort', cancelStream, { once: true });
  scope.signal.addEventListener('abort', cancelStream, { once: true });

  try {
    for await (const event of stream) {
      if (canceled || options.signal?.aborted || scope.signal.aborted) {
        cancelStream();
        return { status: 'canceled', text: accumulated };
      }

      if (event.type === 'delta') {
        accumulated += event.text;
        options.onDelta?.(accumulated);
      } else if (event.type === 'failed') {
        return {
          status: 'failed',
          message: event.actionHint || event.reasonCode || 'AI generation failed.',
          text: accumulated,
        };
      } else if (event.type === 'completed') {
        break;
      }
    }

    if (canceled || options.signal?.aborted || scope.signal.aborted) {
      return { status: 'canceled', text: accumulated };
    }

    const yamlCandidate = options.mode === 'yaml'
      ? extractYamlFromAiOutput(accumulated, currentYaml)
      : null;

    return {
      status: 'completed',
      text: accumulated,
      yamlCandidate,
    };
  } catch (error) {
    if (canceled || options.signal?.aborted || scope.signal.aborted) {
      return { status: 'canceled', text: accumulated };
    }
    return {
      status: 'failed',
      message: error instanceof Error ? error.message : 'AI request failed.',
      text: accumulated,
    };
  } finally {
    options.signal?.removeEventListener('abort', cancelStream);
    scope.signal.removeEventListener('abort', cancelStream);
  }
}
