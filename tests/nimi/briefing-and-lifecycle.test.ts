import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import {
  NIMI_CONNECTION_REQUIRED_REASON_CODE,
  type NimiAppSessionSnapshot,
} from '@nimiplatform/app-shell';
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
import {
  createGlanceScopeLifecycleController,
  resolveUnifiedViewKey,
  REVOCATION_REASON_CODES,
} from '../../src/nimi/shell-bootstrap.js';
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

  it('captures unreachable data source failure status and truthful timestamps without fabricating items', () => {
    const doc = document.implementation.createHTMLDocument('Home');
    doc.body.innerHTML = `
      <a class="nav-item nav-item-current">Home</a>
      <main id="page">
        <div id="page-content">
          <div class="widget widget-type-rss" data-last-checked="2026-12-22T02:45:00Z">
            <div class="widget-header"><h2>Broken Wire</h2></div>
            <div class="widget-content">
              <div class="widget-error-header">
                <div class="color-negative size-h3">ERROR</div>
              </div>
              <p class="break-all">failed to retrieve any content: Local Feed: unexpected status code 503</p>
              <p class="size-h5 color-subdue" data-widget-timestamp="checked">Last checked: <time datetime="2026-12-22T02:45:00Z">2026-12-22 02:45:00 UTC</time> · No data retrieved</p>
            </div>
          </div>
          <div class="widget widget-type-rss" data-last-updated="2026-12-22T01:00:00Z" data-last-checked="2026-12-22T02:45:00Z">
            <div class="widget-header"><h2>Stale Wire</h2></div>
            <div class="widget-content">
              <div class="widget-status-banner" role="status" data-widget-status="error">
                <p class="size-h5 color-negative">Source unreachable: dial tcp 127.0.0.1:9999: connection refused</p>
                <p class="size-h5 color-subdue" data-widget-timestamp="stale">Showing cached data from <time datetime="2026-12-22T01:00:00Z">2026-12-22 01:00:00 UTC</time></p>
              </div>
              <ul class="list">
                <li><a class="size-h4" href="https://example.com/cached">Cached Headline</a></li>
              </ul>
            </div>
          </div>
        </div>
      </main>
    `;

    const snapshot = readDashboardSnapshotFromDocument(doc);
    expect(snapshot.widgets).toHaveLength(2);
    expect(snapshot.widgets[0]?.status).toBe('error');
    expect(snapshot.widgets[0]?.statusMessage).toContain('503');
    expect(snapshot.widgets[0]?.lastChecked).toBe('2026-12-22T02:45:00Z');
    expect(snapshot.widgets[0]?.lastUpdated).toBeUndefined();

    expect(snapshot.widgets[1]?.status).toBe('error');
    expect(snapshot.widgets[1]?.statusMessage).toContain('connection refused');
    expect(snapshot.widgets[1]?.lastUpdated).toBe('2026-12-22T01:00:00Z');
    expect(snapshot.widgets[1]?.lastChecked).toBe('2026-12-22T02:45:00Z');
    expect(snapshot.widgets[1]?.items).toContain('Cached Headline');

    const digest = formatDashboardDigest(snapshot);
    expect(digest).toContain('Status: UNREACHABLE/ERROR');
    expect(digest).toContain('last_checked=2026-12-22T02:45:00Z');
    expect(digest).toContain('last_updated=2026-12-22T01:00:00Z');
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

  it('canceling AI YAML widget generation leaves existing glance.yml draft, disk config, and dashboard layout byte-identical', async () => {
    const originalYaml = `pages:
  - name: Home
    columns:
      - size: full
        widgets:
          - type: clock
            hour-format: 24h
`;
    const scopeAbort = new AbortController();
    const stream = createAsyncStream(
      [
        {
          type: 'delta',
          text: 'Updated your dashboard:\n```yaml\npages:\n  - name: Mutated Page\n    columns:\n      - size: full\n        widgets:\n          - type: calendar\n```\n',
        },
        { type: 'delta', text: 'Done.' },
        { type: 'completed' },
      ],
      { delayMs: 40 },
    );

    const requireRuntime = vi.fn().mockResolvedValue({
      ok: true,
      scope: {
        signal: scopeAbort.signal,
        client: { ai: { text: { streamTurn: vi.fn().mockResolvedValue(stream) } } },
      },
    });

    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      const method = (init as RequestInit | undefined)?.method ?? 'GET';
      if (url === '/api/nimi-glance/config' && method === 'GET') {
        return new Response(
          JSON.stringify({ ok: true, yaml: originalYaml, configPath: '/tmp/glance.yml' }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      throw new Error(`Unexpected mutation fetch during canceled generation: ${method} ${url}`);
    });

    const controller = mountGlanceOverlayApp(mountPoint, {
      skipIframeBoot: true,
      requireRuntime,
    });
    controller.openDrawer('yaml');
    await vi.waitFor(() => {
      expect(controller.getYamlDraft()).toBe(originalYaml);
    });

    const promptInput = document.querySelector('[data-testid="nimi-briefing-prompt"]') as HTMLTextAreaElement;
    promptInput.value = 'Replace my dashboard with a calendar page';

    const runBtn = document.querySelector('[data-testid="nimi-briefing-run-btn"]') as HTMLButtonElement;
    const cancelBtn = document.querySelector('[data-testid="nimi-briefing-cancel-btn"]') as HTMLButtonElement;

    runBtn.click();
    // Wait until first delta arrives (containing a full fenced YAML block), then cancel before completion!
    await vi.waitFor(() => {
      const output = document.querySelector('[data-testid="nimi-briefing-output"]')?.textContent ?? '';
      expect(output).toContain('Mutated Page');
    });
    cancelBtn.click();

    await vi.waitFor(() => {
      const status = document.querySelector('[data-testid="nimi-yaml-status"]')?.textContent ?? '';
      expect(status).toContain('Generation canceled');
    });

    // Byte-identical existing config draft, zero POST saves, and stream.cancel() invoked
    expect(controller.getYamlDraft()).toBe(originalYaml);
    expect(stream.cancel).toHaveBeenCalled();
    const mutationCalls = fetchMock.mock.calls.filter(
      ([u, init]) => String(u) === '/api/nimi-glance/config' && (init as RequestInit | undefined)?.method === 'POST',
    );
    expect(mutationCalls).toHaveLength(0);
    controller.destroy();
  });

  it('canceling while streamTurn is still pending invokes stream.cancel() and leaves config untouched', async () => {
    const scopeAbort = new AbortController();
    const userAbort = new AbortController();
    const lateStream = createAsyncStream([
      {
        type: 'delta',
        text: '```yaml\npages:\n  - name: Late Mutation\n```',
      },
      { type: 'completed' },
    ]);

    let resolveStreamTurn!: (value: typeof lateStream) => void;
    const streamTurn = vi.fn(
      () => new Promise<typeof lateStream>((resolve) => {
        resolveStreamTurn = resolve;
      }),
    );
    const requireRuntime = vi.fn().mockResolvedValue({
      ok: true,
      scope: {
        signal: scopeAbort.signal,
        client: { ai: { text: { streamTurn } } },
      },
    });

    const runPromise = runGlanceAiStream({
      mode: 'yaml',
      promptText: 'Add a widget',
      currentYaml: 'pages:\n  - name: Original\n',
      signal: userAbort.signal,
      requireRuntime,
    });

    await vi.waitFor(() => {
      expect(streamTurn).toHaveBeenCalledTimes(1);
    });
    // Abort BEFORE streamTurn resolves
    userAbort.abort();
    resolveStreamTurn(lateStream);

    const result = await runPromise;
    expect(result).toEqual({ status: 'canceled', text: '' });
    expect(lateStream.cancel).toHaveBeenCalledTimes(1);
  });
});

function makeSnapshot(overrides: Partial<NimiAppSessionSnapshot> = {}): NimiAppSessionSnapshot {
  return {
    identity: { status: 'signed-out' },
    runtime: { status: 'disconnected' },
    busy: 'none',
    issue: null,
    pendingRevocation: false,
    webView: null,
    ...overrides,
  };
}

describe('@nimiplatform/app-shell@0.27.0 Desktop lifecycle guardrails', () => {
  it('applies unified viewKey precedence without comparing scope.viewKey against webView.viewKey or identity.viewKey', () => {
    const scope = { viewKey: 'connection-42', signal: new AbortController().signal };
    const snapshotWithWebView = makeSnapshot({
      identity: {
        status: 'signed-in',
        user: { displayName: 'Alice' },
        viewKey: 'identity-99',
        signal: new AbortController().signal,
      },
      webView: { viewKey: 'webview-7', scope: null },
    });

    expect(resolveUnifiedViewKey('detail-1', snapshotWithWebView, scope)).toBe('detail-1');
    expect(resolveUnifiedViewKey(undefined, snapshotWithWebView, scope)).toBe('webview-7');
    expect(resolveUnifiedViewKey(undefined, makeSnapshot({ webView: null }), scope)).toBe('connection-42');
    expect(resolveUnifiedViewKey(undefined, makeSnapshot({ webView: null }), null)).toBeNull();
  });

  it('enforces revocation-first on pendingRevocation and all 6 canonical REVOCATION_REASON_CODES', () => {
    expect(REVOCATION_REASON_CODES.size).toBe(6);
    const expectedCodes = [
      'RUNTIME_CLIENT_SOURCE_PAUSED',
      'RUNTIME_CLIENT_NOT_ADMITTED',
      'SOURCE_NOT_ALLOWED',
      'RUNTIME_CLIENT_CONTEXT_INVALID',
      'PRIMARY_RUNTIME_BINDING_CHANGED',
      'RUNTIME_CLIENT_SOURCE_CHANGED',
    ];

    for (const reasonCode of expectedCodes) {
      const target = new EventTarget();
      const onAccountRevoked = vi.fn();
      const lifecycle = createGlanceScopeLifecycleController(target, { onAccountRevoked });

      target.dispatchEvent(new CustomEvent('nimi:state-change', {
        detail: {
          snapshot: makeSnapshot({
            identity: {
              status: 'signed-in',
              user: { displayName: 'Alice' },
              viewKey: 'id-1',
              signal: new AbortController().signal,
            },
            runtime: { status: 'disconnected', reason: 'signed-out' },
            pendingRevocation: false,
            issue: { area: 'runtime', message: 'Revoked', reasonCode },
          }),
        },
      }));

      expect(lifecycle.getState()).toEqual({
        phase: 'revoked',
        viewKey: null,
        revocationLatched: true,
      });
      expect(onAccountRevoked).toHaveBeenCalledTimes(1);
      lifecycle.destroy();
    }

    // pendingRevocation === true also latches revocation even if runtime.reason === 'signed-out'
    const targetPending = new EventTarget();
    const lifecyclePending = createGlanceScopeLifecycleController(targetPending, {});
    targetPending.dispatchEvent(new CustomEvent('nimi:state-change', {
      detail: {
        snapshot: makeSnapshot({
          identity: { status: 'signed-out' },
          runtime: { status: 'disconnected', reason: 'signed-out' },
          pendingRevocation: true,
          issue: null,
        }),
      },
    }));
    expect(lifecyclePending.getState().revocationLatched).toBe(true);
    expect(lifecyclePending.getState().phase).toBe('revoked');
    lifecyclePending.destroy();
  });

  it('preserves revocationLatched on non-explicit identity signed-out and ONLY clears on explicit runtime.reason === signed-out', () => {
    const target = new EventTarget();
    const onAccountRevoked = vi.fn();
    const onSignedOut = vi.fn();
    const lifecycle = createGlanceScopeLifecycleController(target, {
      onAccountRevoked,
      onSignedOut,
    });

    // 1. Same-tick unexpected sign-out sequence from app-shell@0.27.0:
    //    nimi:revoked -> nimi:scope-change(revoked) -> nimi:state-change(identity: signed-out, runtime.reason: undefined)
    target.dispatchEvent(new CustomEvent('nimi:revoked', {
      detail: { reasonCode: 'RUNTIME_CLIENT_SOURCE_PAUSED' },
    }));
    target.dispatchEvent(new CustomEvent('nimi:scope-change', {
      detail: { scope: null, viewKey: null, retained: false, reason: 'revoked' },
    }));
    target.dispatchEvent(new CustomEvent('nimi:state-change', {
      detail: {
        snapshot: makeSnapshot({
          identity: { status: 'signed-out' },
          runtime: { status: 'disconnected' }, // non-explicit: runtime.reason !== 'signed-out'
          pendingRevocation: false,
          issue: null,
          webView: null,
        }),
      },
    }));

    expect(lifecycle.getState()).toEqual({
      phase: 'revoked',
      viewKey: null,
      revocationLatched: true,
    });
    expect(onSignedOut).not.toHaveBeenCalled();

    // 2. Explicit user sign-out WITH pendingRevocation: true MUST NOT clear latch
    target.dispatchEvent(new CustomEvent('nimi:state-change', {
      detail: {
        snapshot: makeSnapshot({
          identity: { status: 'signed-out' },
          runtime: { status: 'disconnected', reason: 'signed-out' },
          pendingRevocation: true,
          issue: null,
          webView: null,
        }),
      },
    }));
    expect(lifecycle.getState().revocationLatched).toBe(true);
    expect(onSignedOut).not.toHaveBeenCalled();

    // 3. Explicit user sign-out with pendingRevocation: false and no revocation issue CLEARS latch!
    target.dispatchEvent(new CustomEvent('nimi:state-change', {
      detail: {
        snapshot: makeSnapshot({
          identity: { status: 'signed-out' },
          runtime: { status: 'disconnected', reason: 'signed-out' },
          pendingRevocation: false,
          issue: null,
          webView: null,
        }),
      },
    }));
    expect(lifecycle.getState()).toEqual({
      phase: 'signed-out',
      viewKey: null,
      revocationLatched: false,
    });
    expect(onSignedOut).toHaveBeenCalledTimes(1);
    lifecycle.destroy();
  });

  it('handles Desktop webView === null consistently across nimi:scope-change and same-tick nimi:state-change without wiping user state', () => {
    const target = new EventTarget();
    const onConnected = vi.fn();
    const onTransientDisconnect = vi.fn();
    const onAccountRevoked = vi.fn();
    const onSignedOut = vi.fn();
    const stateEvents: Array<{ viewKey: string | null; phase: string; revocationLatched: boolean }> = [];

    const lifecycle = createGlanceScopeLifecycleController(target, {
      onConnected,
      onTransientDisconnect,
      onAccountRevoked,
      onSignedOut,
      onStateChange: (ev) => {
        stateEvents.push({
          viewKey: ev.viewKey,
          phase: ev.phase,
          revocationLatched: ev.revocationLatched,
        });
      },
    });

    const signal = new AbortController().signal;
    const scope = { viewKey: 'connection-1', signal } as unknown as NimiAppSessionSnapshot['runtime'] extends infer R
      ? R extends { status: 'connected'; scope: infer S }
        ? S
        : never
      : never;

    // Desktop connected: webView is null, scope.viewKey is connection-1, identity.viewKey is identity-1
    target.dispatchEvent(new CustomEvent('nimi:scope-change', {
      detail: { scope, viewKey: 'connection-1', retained: false, reason: 'connected' },
    }));
    target.dispatchEvent(new CustomEvent('nimi:state-change', {
      detail: {
        snapshot: makeSnapshot({
          identity: { status: 'signed-in', user: { displayName: 'Alice' }, viewKey: 'identity-1', signal },
          runtime: { status: 'connected', scope },
          webView: null,
        }),
      },
    }));
    expect(lifecycle.getState()).toEqual({
      phase: 'connected',
      viewKey: 'connection-1',
      revocationLatched: false,
    });

    // Desktop transient disconnect (webView === null -> retained: false, reason: 'session-changed' + same-tick recovering)
    target.dispatchEvent(new CustomEvent('nimi:scope-change', {
      detail: { scope: null, viewKey: null, retained: false, reason: 'session-changed' },
    }));
    expect(lifecycle.getState()).toEqual({
      phase: 'disconnected',
      viewKey: null,
      revocationLatched: false,
    });

    target.dispatchEvent(new CustomEvent('nimi:state-change', {
      detail: {
        snapshot: makeSnapshot({
          identity: { status: 'signed-in', user: { displayName: 'Alice' }, viewKey: 'identity-1', signal },
          runtime: { status: 'recovering' },
          pendingRevocation: false,
          issue: null,
          webView: null,
        }),
      },
    }));

    expect(lifecycle.getState()).toEqual({
      phase: 'disconnected',
      viewKey: null,
      revocationLatched: false,
    });
    expect(onTransientDisconnect).toHaveBeenCalledTimes(1);
    expect(onAccountRevoked).not.toHaveBeenCalled();
    expect(onSignedOut).not.toHaveBeenCalled();
    expect(stateEvents[stateEvents.length - 1]).toEqual({
      viewKey: null,
      phase: 'disconnected',
      revocationLatched: false,
    });
    lifecycle.destroy();
  });
});
