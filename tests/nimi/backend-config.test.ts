// @vitest-environment node
import { existsSync } from 'node:fs';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import {
  atomicWriteConfigWithBackup,
  enqueueConfigDiskWrite,
  ensureStarterGlanceConfig,
  extractSafeThemeSetCookie,
  extractThemeCookieHeader,
  GlanceBackend,
  parseReadyPortLine,
  shouldProxyToGlance,
  stripGlanceProxyPrefix,
} from '../../src-electron/backend.js';
import { DEFAULT_GLANCE_YAML } from '../../src-electron/default-config.js';
import { createAccountScopedSessionResetter } from '../../src-electron/session-reset.js';

const APP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const COMPANION_BIN = path.join(
  APP_ROOT,
  '.nimi',
  'local',
  'backend',
  process.platform === 'win32' ? 'glance.exe' : 'glance',
);

describe('Glance Electron companion backend utilities', () => {
  it('matches proxy paths, strips prefixes, and sanitizes theme cookies', () => {
    expect(shouldProxyToGlance('/__glance')).toBe(true);
    expect(shouldProxyToGlance('/__glance/home')).toBe(true);
    expect(shouldProxyToGlance('/__glance/api/pages/home/content/')).toBe(true);
    expect(shouldProxyToGlance('/api/nimi-glance/config')).toBe(false);
    expect(shouldProxyToGlance('/')).toBe(false);

    expect(stripGlanceProxyPrefix('/__glance')).toBe('/');
    expect(stripGlanceProxyPrefix('/__glance/')).toBe('/');
    expect(stripGlanceProxyPrefix('/__glance/home')).toBe('/home');
    expect(stripGlanceProxyPrefix('/__glance/static/abc/css/bundle.css')).toBe('/static/abc/css/bundle.css');

    expect(parseReadyPortLine('__NIMI_GLANCE_READY__={"ready":54321}')).toBe(54321);
    expect(parseReadyPortLine('__NIMI_GLANCE_READY__={"ready":0}')).toBeNull();
    expect(parseReadyPortLine('Starting server on :8080')).toBeNull();

    expect(extractThemeCookieHeader('session=secret; theme=catppuccin-mocha; other=1')).toBe('theme=catppuccin-mocha');
    expect(extractThemeCookieHeader('theme=bad/inject; other=1')).toBeNull();
    expect(extractSafeThemeSetCookie('theme=default-light; Path=/__glance/; HttpOnly')).toContain('theme=default-light; Path=/__glance/');
    expect(extractSafeThemeSetCookie('auth_token=abc123; Path=/')).toBeNull();
  });

  it('provisions starter glance.yml once without clobbering existing config and backs up on save', async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), 'glance-cfg-test-'));
    try {
      const cfgPath = path.join(tempDir, 'glance', 'glance.yml');
      const first = await ensureStarterGlanceConfig(cfgPath);
      expect(first.created).toBe(true);
      expect(await readFile(cfgPath, 'utf8')).toBe(DEFAULT_GLANCE_YAML);

      const customYaml = 'pages:\n  - name: Custom\n    columns:\n      - size: full\n        widgets:\n          - type: clock\n';
      await writeFile(cfgPath, customYaml, 'utf8');

      const second = await ensureStarterGlanceConfig(cfgPath);
      expect(second.created).toBe(false);
      expect(await readFile(cfgPath, 'utf8')).toBe(customYaml);

      const nextYaml = 'pages:\n  - name: Updated\n    columns:\n      - size: full\n        widgets:\n          - type: calendar\n';
      const { backupPath } = await atomicWriteConfigWithBackup(cfgPath, nextYaml);
      expect(await readFile(cfgPath, 'utf8')).toBe(nextYaml);
      expect(await readFile(backupPath, 'utf8')).toBe(customYaml);

      // Zero leftover temp files after atomic randomUUID() rename
      const entries = await readdir(path.dirname(cfgPath));
      expect(entries.filter((name) => name.includes('.tmp.'))).toEqual([]);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it('serializes concurrent writes to the same canonical config path strictly in FIFO order', async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), 'glance-fifo-test-'));
    try {
      const cfgPath = path.join(tempDir, 'glance', 'glance.yml');
      const altCasePath = process.platform === 'win32'
        ? path.join(tempDir, 'GLANCE', 'GLANCE.YML')
        : cfgPath;
      const order: string[] = [];

      const first = enqueueConfigDiskWrite(cfgPath, async () => {
        order.push('start-1');
        await new Promise((resolve) => setTimeout(resolve, 30));
        order.push('end-1');
        return 1;
      });
      const second = enqueueConfigDiskWrite(altCasePath, async () => {
        order.push('start-2');
        order.push('end-2');
        return 2;
      });

      const results = await Promise.all([first, second]);
      expect(results).toEqual([1, 2]);
      expect(order).toEqual(['start-1', 'end-1', 'start-2', 'end-2']);

      // Concurrent atomicWriteConfigWithBackup calls finish cleanly with last FIFO write winning
      await Promise.all([
        atomicWriteConfigWithBackup(cfgPath, 'pages:\n  - name: First\n'),
        atomicWriteConfigWithBackup(cfgPath, 'pages:\n  - name: Second\n'),
        atomicWriteConfigWithBackup(cfgPath, 'pages:\n  - name: Third\n'),
      ]);
      expect(await readFile(cfgPath, 'utf8')).toBe('pages:\n  - name: Third\n');
      expect(await readFile(`${cfgPath}.bak`, 'utf8')).toBe('pages:\n  - name: Second\n');
      const entries = await readdir(path.dirname(cfgPath));
      expect(entries.filter((name) => name.includes('.tmp.'))).toEqual([]);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });
});

describe('Desktop onSessionInvalidated unconditional teardown', () => {
  it('tears down Go backend and windows unconditionally with ZERO cause.retryable retention', async () => {
    const events: string[] = [];
    let resettingFlag = false;
    const destroyWin = vi.fn(() => {
      events.push('destroy-window');
    });
    const stopBackend = vi.fn(() => {
      events.push('stop-backend');
    });
    const restartBackend = vi.fn(() => {
      events.push('restart-backend');
    });
    let resolveCreate!: () => void;
    const createMainWindow = vi.fn(
      () => new Promise<void>((resolve) => {
        events.push('create-window');
        resolveCreate = resolve;
      }),
    );

    const reset = createAccountScopedSessionResetter({
      isQuitting: () => false,
      setResettingRenderer: (value) => {
        resettingFlag = value;
        events.push(`resetting:${String(value)}`);
      },
      stopBackend,
      restartBackend,
      getWindows: () => [{ destroy: destroyWin }],
      createMainWindow,
    });

    // Even when cause.retryable === true, MUST execute full unconditional teardown + restart!
    reset({ retryable: true, reasonCode: 'RUNTIME_UNAVAILABLE' });

    expect(stopBackend).toHaveBeenCalledTimes(1);
    expect(destroyWin).toHaveBeenCalledTimes(1);
    expect(restartBackend).toHaveBeenCalledTimes(1);
    expect(createMainWindow).toHaveBeenCalledTimes(1);
    expect(resettingFlag).toBe(true);

    resolveCreate();
    await Promise.resolve();
    await Promise.resolve();

    expect(resettingFlag).toBe(false);
    expect(events).toEqual([
      'stop-backend',
      'resetting:true',
      'destroy-window',
      'restart-backend',
      'create-window',
      'resetting:false',
    ]);
  });

  it('still stops Go backend when quitting or when no windows are open, without reopening windows', () => {
    const stopBackend = vi.fn();
    const restartBackend = vi.fn();
    const createMainWindow = vi.fn(async () => undefined);

    const resetWhileQuitting = createAccountScopedSessionResetter({
      isQuitting: () => true,
      setResettingRenderer: vi.fn(),
      stopBackend,
      restartBackend,
      getWindows: () => [{ destroy: vi.fn() }],
      createMainWindow,
    });
    resetWhileQuitting({ retryable: true });
    expect(stopBackend).toHaveBeenCalledTimes(1);
    expect(restartBackend).not.toHaveBeenCalled();
    expect(createMainWindow).not.toHaveBeenCalled();

    const resetWithNoWindows = createAccountScopedSessionResetter({
      isQuitting: () => false,
      setResettingRenderer: vi.fn(),
      stopBackend,
      restartBackend,
      getWindows: () => [],
      createMainWindow,
    });
    resetWithNoWindows({ retryable: false });
    expect(stopBackend).toHaveBeenCalledTimes(2);
    expect(restartBackend).not.toHaveBeenCalled();
    expect(createMainWindow).not.toHaveBeenCalled();
  });
});

describe.skipIf(!existsSync(COMPANION_BIN))('Glance compiled Go companion lifecycle', () => {
  it('starts on ephemeral loopback, enforces host key, validates YAML, and hot-reloads synchronously', async () => {
    const tempUserData = await mkdtemp(path.join(os.tmpdir(), 'glance-companion-e2e-'));
    const backend = new GlanceBackend(APP_ROOT, tempUserData, false);
    try {
      const port = await backend.waitForPort();
      expect(port).toBeGreaterThan(0);

      // Direct unauthenticated request without X-Nimi-Host-Key MUST be rejected (403)
      const directResp = await fetch(`http://127.0.0.1:${port}/api/healthz`);
      expect(directResp.status).toBe(403);

      // Proxied request injects host key and succeeds
      const proxiedHealth = await backend.proxyRequest(
        '/__glance/api/healthz',
        '',
        new Request('http://127.0.0.1:4427/__glance/api/healthz'),
      );
      expect(proxiedHealth.status).toBe(200);

      // Proxied root page serves Glance HTML with forced /__glance base URL
      const proxiedRoot = await backend.proxyRequest(
        '/__glance/',
        '',
        new Request('http://127.0.0.1:4427/__glance/'),
      );
      expect(proxiedRoot.status).toBe(200);
      const html = await proxiedRoot.text();
      expect(html).toContain('href="/__glance/home"');
      expect(html).toContain('href="/__glance/startpage"');

      // Validate invalid YAML fails closed without mutating config
      const invalidCheck = await backend.validateConfig('pages: []\n');
      expect(invalidCheck.valid).toBe(false);

      // Save updated YAML: validates, backs up glance.yml.bak, reloads synchronously on same port
      const updatedYaml = `pages:
  - name: Morning Command
    columns:
      - size: full
        widgets:
          - type: clock
            hour-format: 24h
            timezones:
              - timezone: Asia/Tokyo
                label: Tokyo
`;
      const saved = await backend.saveConfig(updatedYaml);
      expect(saved.ok).toBe(true);
      expect(saved.pages[0]?.title).toBe('Morning Command');
      expect(existsSync(`${backend.getConfigPath()}.bak`)).toBe(true);

      const reloadedRoot = await backend.proxyRequest(
        '/__glance/',
        '',
        new Request('http://127.0.0.1:4427/__glance/'),
      );
      expect(reloadedRoot.status).toBe(200);
      const reloadedHtml = await reloadedRoot.text();
      expect(reloadedHtml).toContain('Morning Command');
    } finally {
      backend.stop();
      await new Promise((resolve) => setTimeout(resolve, 150));
      await rm(tempUserData, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  }, 30_000);

  it('composes loopback RSS source, refreshes on reload, shows truthful unreachable status/timestamp, and stops cleanly on invalidation', async () => {
    let feedMode: 'v1' | 'v2' | 'down' = 'v1';
    const feedServer = http.createServer((_req, res) => {
      if (feedMode === 'down') {
        res.writeHead(503, { 'content-type': 'text/plain' });
        res.end('Upstream feed unavailable');
        return;
      }
      const itemTitle = feedMode === 'v1' ? 'Synthetic Loopback Item One' : 'Synthetic Loopback Item Two';
      res.writeHead(200, { 'content-type': 'application/rss+xml; charset=utf-8' });
      res.end(`<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0">
  <channel>
    <title>Loopback News</title>
    <link>http://127.0.0.1/</link>
    <description>Local test feed</description>
    <item>
      <title>${itemTitle}</title>
      <link>http://127.0.0.1/${feedMode}</link>
      <pubDate>Mon, 22 Dec 2026 02:00:00 GMT</pubDate>
    </item>
  </channel>
</rss>`);
    });

    await new Promise<void>((resolve) => feedServer.listen(0, '127.0.0.1', () => resolve()));
    const { port: feedPort } = feedServer.address() as AddressInfo;
    const feedUrl = `http://127.0.0.1:${feedPort}/rss.xml`;

    const tempUserData = await mkdtemp(path.join(os.tmpdir(), 'glance-loopback-e2e-'));
    const backend = new GlanceBackend(APP_ROOT, tempUserData, false);
    try {
      await backend.waitForPort();

      const composedYaml = `pages:
  - name: Home
    columns:
      - size: full
        widgets:
          - type: rss
            title: Loopback Wire
            cache: 1h
            feeds:
              - url: ${feedUrl}
                title: Loopback News
`;
      const saved = await backend.saveConfig(composedYaml);
      expect(saved.ok).toBe(true);

      // 1. Initial load renders live loopback item + truthful data timestamp
      const contentV1 = await backend.proxyRequest(
        '/__glance/api/pages/home/content/',
        '',
        new Request('http://127.0.0.1:4427/__glance/api/pages/home/content/'),
      );
      expect(contentV1.status).toBe(200);
      const htmlV1 = await contentV1.text();
      expect(htmlV1).toContain('Synthetic Loopback Item One');
      expect(htmlV1).toContain('data-last-updated=');
      expect(htmlV1).toContain('Updated:');

      // 2. Update loopback feed and reload config -> verifies content refresh
      feedMode = 'v2';
      await backend.saveConfig(composedYaml);
      const contentV2 = await backend.proxyRequest(
        '/__glance/api/pages/home/content/',
        '',
        new Request('http://127.0.0.1:4427/__glance/api/pages/home/content/'),
      );
      expect(contentV2.status).toBe(200);
      const htmlV2 = await contentV2.text();
      expect(htmlV2).toContain('Synthetic Loopback Item Two');
      expect(htmlV2).not.toContain('Synthetic Loopback Item One');

      // 3. Upstream goes down (503) -> reload shows actual failure + truthful checked timestamp, no fake items
      feedMode = 'down';
      await backend.saveConfig(composedYaml);
      const contentDown = await backend.proxyRequest(
        '/__glance/api/pages/home/content/',
        '',
        new Request('http://127.0.0.1:4427/__glance/api/pages/home/content/'),
      );
      expect(contentDown.status).toBe(200);
      const htmlDown = await contentDown.text();
      expect(htmlDown).toContain('ERROR');
      expect(htmlDown).toContain('Loopback News');
      expect(htmlDown).toContain('503');
      expect(htmlDown).toContain('Last checked:');
      expect(htmlDown).toContain('No data retrieved');
      expect(htmlDown).not.toContain('Synthetic Loopback Item');

      // 4. Unconditional session invalidation cleanly stops the real Go companion backend
      const resetter = createAccountScopedSessionResetter({
        isQuitting: () => true,
        setResettingRenderer: () => undefined,
        stopBackend: () => backend.stop(),
        restartBackend: () => undefined,
        getWindows: () => [],
        createMainWindow: async () => undefined,
      });
      resetter({ retryable: true });
      expect(backend.isStopped()).toBe(true);
      await expect(
        backend.proxyRequest(
          '/__glance/api/healthz',
          '',
          new Request('http://127.0.0.1:4427/__glance/api/healthz'),
        ),
      ).rejects.toThrow();
    } finally {
      backend.stop();
      await new Promise<void>((resolve) => feedServer.close(() => resolve()));
      await new Promise((resolve) => setTimeout(resolve, 150));
      await rm(tempUserData, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  }, 30_000);
});
