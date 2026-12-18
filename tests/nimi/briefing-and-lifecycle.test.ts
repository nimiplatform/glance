import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { NIMI_CONNECTION_REQUIRED_REASON_CODE } from '@nimiplatform/app-shell';
import {
  BRIEFING_SLOT_ID,
  buildDailyBriefingMessages,
  buildYamlArchitectMessages,
  extractYamlFromAiOutput,
  runGlanceAiStream,
} from '../../src/nimi/briefing.js';
import {
  formatDashboardDigest,
  readDashboardSnapshotFromDocument,
} from '../../src/nimi/dashboard-reader.js';
import { mountGlanceOverlayApp } from '../../src/overlay/app.js';

function createAsyncStream<T>(
  events: T[],
  options: { delayMs?: number; onCancel?: () => void } = {},
) {
  let canceled = false;
  const cancel = vi.fn(async () => {
    canceled = true;
    options.onCancel?.();
  });

  const iterable = {
    cancel,
    async *[Symbol.asyncIterator]() {
      for (const event of events) {
        if (options.delayMs) {
          await new Promise((resolve) => setTimeout(resolve, options.delayMs));
        }
        if (canceled) return;
        yield event;
      }
    },
  };
  return iterable;
}

describe('Glance dashboard DOM reader', () => {
  it('extracts headlines, clock, weather, markets, and to-dos from a Glance page document', () => {
    const doc = document.implementation.createHTMLDocument('Home');
    doc.body.innerHTML = `
      <a class="nav-item nav-item-current">Home</a>
      <main id="page">
        <div id="page-content">
          <div class="widget widget-type-clock">
            <div class="widget-header">Clock</div>
            <div class="widget-content">
              <div data-local-time>08:30 Wednesday 18 December</div>
              <div data-time-in-zone="Asia/Tokyo">Tokyo 01:30</div>
            </div>
          </div>
          <div class="widget widget-type-group">
            <div class="widget-header">
              <div class="widget-group-title-current">Hacker News</div>
              <div>Lobsters</div>
            </div>
            <div class="widget-group-contents">
              <div class="widget-group-content-current">
                <ul class="list">
                  <li>
                    <a class="size-h4" href="https://example.com/go">Go 1.27 Performance Notes</a>
                    <div class="list-horizontal-text">214 points · 89 comments</div>
                  </li>
                </ul>
              </div>
              <div>
                <ul class="list"><li><a class="size-h4" href="https://lobste.rs">Hidden Tab Story</a></li></ul>
              </div>
            </div>
          </div>
          <div class="widget widget-type-to-do">
            <div class="widget-header">Today's Focus</div>
            <div class="widget-content">
              <div class="todo-item">
                <input type="checkbox" checked />
                <textarea>Ship Glance adaptation</textarea>
              </div>
              <div class="todo-item">
                <input type="checkbox" />
                <textarea>Review RSS feeds</textarea>
              </div>
            </div>
          </div>
        </div>
      </main>
    `;

    const snapshot = readDashboardSnapshotFromDocument(doc);
    expect(snapshot.pageTitle).toBe('Home');
    expect(snapshot.widgets.map((w) => w.title)).toEqual(['Clock', 'Hacker News', "Today's Focus"]);

    const digest = formatDashboardDigest(snapshot);
    expect(digest).toContain('Go 1.27 Performance Notes');
    expect(digest).not.toContain('Hidden Tab Story');
    expect(digest).toContain('[x] Ship Glance adaptation');
    expect(digest).toContain('[ ] Review RSS feeds');
    expect(digest).toContain('Tokyo 01:30');
  });
});

describe('Glance AI Briefing & YAML Widget Architect engine', () => {
  const starterYaml = `pages:
  - name: Home
    columns:
      - size: small
        widgets:
          - type: calendar
      - size: full
        widgets:
          - type: hacker-news
`;

  it('builds grounded briefing messages and streams deltas to completion', async () => {
    const scopeAbort = new AbortController();
    const stream = createAsyncStream([
      { type: 'delta', text: '### Morning Brief\n' },
      { type: 'delta', text: '- Go 1.27 lands compiler speedups.' },
      { type: 'completed' },
    ]);
    const streamTurn = vi.fn().mockResolvedValue(stream);
    const requireRuntime = vi.fn().mockResolvedValue({
      ok: true,
      scope: {
        signal: scopeAbort.signal,
        client: { ai: { text: { streamTurn } } },
      },
    });

    const deltas: string[] = [];
    const result = await runGlanceAiStream({
      mode: 'briefing',
      promptText: 'Highlight systems news',
      dashboardSnapshot: {
        pageTitle: 'Home',
        pageSlug: 'home',
        capturedAtIso: '2026-12-18T09:00:00Z',
        widgets: [{ title: 'Hacker News', type: 'hacker-news', items: ['Go 1.27 lands'] }],
      },
      onDelta: (text) => deltas.push(text),
      requireRuntime,
    });

    expect(requireRuntime).toHaveBeenCalledWith({
      feature: 'AI Daily Briefing',
      action: 'ai',
      slotId: BRIEFING_SLOT_ID,
    });
    expect(streamTurn).toHaveBeenCalledTimes(1);
    expect(streamTurn.mock.calls[0]?.[0]?.selection).toEqual({ slotId: BRIEFING_SLOT_ID });
    expect(deltas).toEqual([
      '### Morning Brief\n',
      '### Morning Brief\n- Go 1.27 lands compiler speedups.',
    ]);
    expect(result.status).toBe('completed');
    if (result.status === 'completed') {
      expect(result.text).toContain('Go 1.27 lands compiler speedups.');
    }
  });

  it('returns connection-required cleanly when Runtime is disconnected', async () => {
    const requireRuntime = vi.fn().mockResolvedValue({
      ok: false,
      reason: 'Connect Nimi PC to run AI',
      reasonCode: NIMI_CONNECTION_REQUIRED_REASON_CODE,
      prompted: true,
    });

    const result = await runGlanceAiStream({
      mode: 'briefing',
      promptText: '',
      requireRuntime,
    });

    expect(result.status).toBe('connection-required');
  });

  it('cancels stream cleanly on user AbortSignal and scope.signal abort', async () => {
    const scopeAbort = new AbortController();
    const userAbort = new AbortController();
    const stream = createAsyncStream(
      [
        { type: 'delta', text: 'Part 1 ' },
        { type: 'delta', text: 'Part 2 ' },
        { type: 'completed' },
      ],
      { delayMs: 25 },
    );

    const requireRuntime = vi.fn().mockResolvedValue({
      ok: true,
      scope: {
        signal: scopeAbort.signal,
        client: { ai: { text: { streamTurn: vi.fn().mockResolvedValue(stream) } } },
      },
    });

    setTimeout(() => userAbort.abort(), 10);
    const result = await runGlanceAiStream({
      mode: 'briefing',
      promptText: '',
      signal: userAbort.signal,
      requireRuntime,
    });

    expect(result.status).toBe('canceled');
    expect(stream.cancel).toHaveBeenCalled();

    // Also verify scope.signal abort cancels in-flight stream
    const scopeAbort2 = new AbortController();
    const stream2 = createAsyncStream(
      [
        { type: 'delta', text: 'Chunk A ' },
        { type: 'delta', text: 'Chunk B ' },
        { type: 'completed' },
      ],
      { delayMs: 25 },
    );
    const requireRuntime2 = vi.fn().mockResolvedValue({
      ok: true,
      scope: {
        signal: scopeAbort2.signal,
        client: { ai: { text: { streamTurn: vi.fn().mockResolvedValue(stream2) } } },
      },
    });

    setTimeout(() => scopeAbort2.abort(), 10);
    const result2 = await runGlanceAiStream({
      mode: 'yaml',
      promptText: 'Add Tokyo clock',
      currentYaml: starterYaml,
      requireRuntime: requireRuntime2,
    });

    expect(result2.status).toBe('canceled');
    expect(stream2.cancel).toHaveBeenCalled();
  });

  it('extracts full YAML configs and merges single-widget snippets with todo->to-do normalization', () => {
    const fullReply = `Added world clocks and an AI RSS widget.

\`\`\`yaml
pages:
  - name: Home
    columns:
      - size: small
        widgets:
          - type: clock
            timezones:
              - timezone: Asia/Tokyo
                label: Tokyo
          - type: todo
            title: Tasks
      - size: full
        widgets:
          - type: rss
            title: AI Research
            feeds:
              - url: https://simonwillison.net/atom/everything/
\`\`\`
`;
    const extractedFull = extractYamlFromAiOutput(fullReply, starterYaml);
    expect(extractedFull?.mode).toBe('full');
    expect(extractedFull?.yaml).toContain('type: to-do');
    expect(extractedFull?.yaml).not.toContain('type: todo');

    const snippetReply = `Here is the clock widget:\n\`\`\`yaml\ntype: clock\nhour-format: 24h\ntimezones:\n  - timezone: Asia/Tokyo\n    label: Tokyo\n\`\`\``;
    const extractedSnippet = extractYamlFromAiOutput(snippetReply, starterYaml);
    expect(extractedSnippet?.mode).toBe('merged-widget');
    expect(extractedSnippet?.yaml).toContain('Asia/Tokyo');
    expect(extractedSnippet?.yaml).toContain('hacker-news');

    const msgs = buildYamlArchitectMessages(starterYaml, 'Add Tokyo clock', 'Home');
    expect(msgs[0]?.text).toContain('to-do');
    expect(msgs[1]?.text).toBe('Add Tokyo clock');

    const briefMsgs = buildDailyBriefingMessages({
      pageTitle: 'Home',
      pageSlug: 'home',
      capturedAtIso: '2026-12-18T09:00:00Z',
      widgets: [],
    });
    expect(briefMsgs[0]?.text).toContain('Live Glance Dashboard Snapshot');
  });
});

describe('Glance overlay passive startup & transient disconnect preservation', () => {
  let mountPoint: HTMLElement;
  let shellEl: HTMLElement;

  beforeEach(() => {
    document.body.innerHTML = '';
    mountPoint = document.createElement('div');
    mountPoint.id = 'app';
    shellEl = document.createElement('nimi-shell');
    shellEl.setAttribute('app-id', 'io.github.nimiplatform.glance');
    document.body.append(mountPoint, shellEl);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('starts passively without calling requireNimiRuntime and preserves state on transient scope: null', async () => {
    const scopeAbort = new AbortController();
    const stream = createAsyncStream([
      { type: 'delta', text: 'Executive morning briefing ready.' },
      { type: 'completed' },
    ]);
    const requireRuntime = vi.fn().mockResolvedValue({
      ok: true,
      scope: {
        signal: scopeAbort.signal,
        client: { ai: { text: { streamTurn: vi.fn().mockResolvedValue(stream) } } },
      },
    });

    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ ok: true, yaml: 'pages:\n  - name: Home\n', configPath: '/tmp/glance.yml' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );

    const controller = mountGlanceOverlayApp(mountPoint, {
      skipIframeBoot: true,
      requireRuntime,
    });

    // Passive startup checks
    expect(requireRuntime).not.toHaveBeenCalled();
    expect(document.querySelectorAll('nimi-shell')).toHaveLength(1);
    const triggerBtn = document.querySelector('[data-testid="nimi-glance-ai-btn"]') as HTMLButtonElement;
    const runBtn = document.querySelector('[data-testid="nimi-briefing-run-btn"]') as HTMLButtonElement;
    const outputEl = document.querySelector('[data-testid="nimi-briefing-output"]') as HTMLElement;
    expect(triggerBtn).toBeTruthy();
    expect(runBtn.textContent).toBe('Generate Briefing');

    // Open drawer and run briefing on demand
    triggerBtn.click();
    runBtn.click();
    await vi.waitFor(() => {
      expect(outputEl.textContent).toContain('Executive morning briefing ready.');
    });
    expect(requireRuntime).toHaveBeenCalledTimes(1);

    // Switch to YAML tab so editor loads current glance.yml
    const yamlTab = document.querySelector('[data-testid="nimi-mode-yaml"]') as HTMLButtonElement;
    yamlTab.click();
    await vi.waitFor(() => {
      expect(controller.getYamlDraft()).toContain('name: Home');
    });
    expect(fetchMock).toHaveBeenCalled();

    // Emit transient disconnect (scope: null, retained: true): MUST NOT wipe briefing or YAML editor!
    shellEl.dispatchEvent(new CustomEvent('nimi:scope-change', {
      detail: { scope: null, retained: true, reason: 'transient-disconnect' },
    }));

    expect(controller.getBriefingText()).toBe('Executive morning briefing ready.');
    expect(controller.getYamlDraft()).toContain('name: Home');
    expect(document.querySelector('[data-testid="glance-viewport"]')).toBeTruthy();

    // Emit genuine sign-out/revocation (retained: false, reason: 'signed-out'): clears AI cache only, keeps glance.yml!
    shellEl.dispatchEvent(new CustomEvent('nimi:scope-change', {
      detail: { scope: null, retained: false, reason: 'signed-out' },
    }));
    expect(controller.getBriefingText()).toBe('');
    expect(controller.getYamlDraft()).toContain('name: Home');

    controller.destroy();
  });

  it('applies YAML via /api/nimi-glance/config on clicking nimi-yaml-apply-btn', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url === '/api/nimi-glance/config') {
        return new Response(
          JSON.stringify({ ok: true, yaml: 'pages:\n  - name: Home\n', configPath: '/tmp/glance.yml', pages: [{ title: 'Home', slug: 'home' }] }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ valid: true, pages: [{ title: 'Home', slug: 'home' }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });

    const controller = mountGlanceOverlayApp(mountPoint, { skipIframeBoot: true });
    controller.openDrawer('yaml');
    await vi.waitFor(() => {
      expect(controller.getYamlDraft()).toContain('name: Home');
    });

    const editor = document.querySelector('[data-testid="nimi-yaml-editor"]') as HTMLTextAreaElement;
    editor.value = 'pages:\n  - name: Updated Home\n';
    const applyBtn = document.querySelector('[data-testid="nimi-yaml-apply-btn"]') as HTMLButtonElement;
    applyBtn.click();

    await vi.waitFor(() => {
      const status = document.querySelector('[data-testid="nimi-yaml-status"]')?.textContent ?? '';
      expect(status).toContain('Saved to glance.yml');
    });

    const postCall = fetchMock.mock.calls.find(
      ([u, init]) => String(u) === '/api/nimi-glance/config' && (init as RequestInit | undefined)?.method === 'POST',
    );
    expect(postCall).toBeTruthy();
    controller.destroy();
  });
});
