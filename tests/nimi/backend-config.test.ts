// @vitest-environment node
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  atomicWriteConfigWithBackup,
  ensureStarterGlanceConfig,
  extractSafeThemeSetCookie,
  extractThemeCookieHeader,
  GlanceBackend,
  parseReadyPortLine,
  shouldProxyToGlance,
  stripGlanceProxyPrefix,
} from '../../src-electron/backend.js';
import { DEFAULT_GLANCE_YAML } from '../../src-electron/default-config.js';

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
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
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
});
