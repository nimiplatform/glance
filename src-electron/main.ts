import path from 'node:path';
import { existsSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { app, BrowserWindow, ipcMain, Menu, net, protocol, session, shell, webContents } from 'electron';
import { configureNimiElectronAppHostProfile } from '@nimiplatform/kit/shell/electron/host-profile';
import {
  GLANCE_PROXY_PREFIX,
  GlanceBackend,
  isNimiGlanceApiPath,
  shouldProxyToGlance,
} from './backend.js';
import { createAccountScopedSessionResetter } from './session-reset.js';

declare const __NIMI_ELECTRON_PRODUCTION__: boolean;

// Bind user data, session data and temp to the Nimi-assigned Host profile before
// any session, window, or Glance companion process initializes.
try {
  configureNimiElectronAppHostProfile(app);
} catch (error) {
  process.stderr.write(`[nimi-app-host-profile] ${error instanceof Error ? error.message : String(error)}\n`);
  app.exit(78);
  throw error;
}

const {
  createNimiElectronAppChromeHost,
  isAllowedElectronRendererUrl,
  NIMI_ELECTRON_APP_ASSET_PROTOCOL_REGISTRATION,
  registerNimiElectronAppBridge,
} = await import('@nimiplatform/kit/shell/electron/main');

const APP_ID = 'io.github.nimiplatform.glance';
const NATIVE_BUNDLE_IDENTIFIER = 'ai.nimi.apps.io.github.nimiplatform.glance';
const IS_PRODUCTION_BUNDLE = typeof __NIMI_ELECTRON_PRODUCTION__ !== 'undefined'
  && __NIMI_ELECTRON_PRODUCTION__;
const currentDir = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(currentDir, '..');
const appIconPath = path.join(
  currentDir,
  process.platform === 'win32'
    ? 'app-icon.ico'
    : process.platform === 'darwin'
      ? 'app-icon-macos.png'
      : 'app-icon.png',
);
if (IS_PRODUCTION_BUNDLE && !existsSync(appIconPath)) {
  throw new Error('Packaged App icon is missing.');
}
const windowIcon = existsSync(appIconPath) ? appIconPath : undefined;
const preloadPath = path.join(currentDir, 'preload.cjs');
const productionRendererUrl = 'https://glance.invalid/';
const developmentRendererUrl = readDevelopmentRendererUrl();
const rendererUrl = developmentRendererUrl || productionRendererUrl;
const allowedRendererUrls = [rendererUrl];

let resettingRenderer = false;
let quitting = false;
let backend: GlanceBackend | undefined;

function startGlanceBackend(): GlanceBackend {
  const instance = new GlanceBackend(appRoot, app.getPath('userData'), IS_PRODUCTION_BUNDLE);
  void instance.waitForPort().catch((error: unknown) => {
    if (!instance.isStopped()) {
      process.stderr.write(`[glance-backend] ${error instanceof Error ? error.message : String(error)}\n`);
    }
  });
  return instance;
}

function stopGlanceBackend(): void {
  const current = backend;
  backend = undefined;
  current?.stop();
}

const resetAccountScopedRenderer = createAccountScopedSessionResetter({
  isQuitting: () => quitting,
  setResettingRenderer: (value) => {
    resettingRenderer = value;
  },
  stopBackend: stopGlanceBackend,
  restartBackend: () => {
    backend = startGlanceBackend();
  },
  getWindows: () => BrowserWindow.getAllWindows(),
  createMainWindow,
  onError: (error) => {
    process.stderr.write(`[nimi-app-session-reset] ${error instanceof Error ? error.message : String(error)}\n`);
  },
});

app.setName('Glance');
if (process.platform === 'win32') {
  app.setAppUserModelId(IS_PRODUCTION_BUNDLE ? NATIVE_BUNDLE_IDENTIFIER : `ai.nimi.dev.apps.${APP_ID}`);
}

const chromeHost = createNimiElectronAppChromeHost({
  metadata: { name: 'Glance', version: '0.8.8' },
  allowedRendererUrls,
  app,
  titleBarStyle: 'native',
  menu: {
    buildFromTemplate: (template) => Menu.buildFromTemplate(template as Electron.MenuItemConstructorOptions[]),
    setApplicationMenu: (menu) => Menu.setApplicationMenu(menu as Electron.Menu | null),
  },
});

protocol.registerSchemesAsPrivileged([
  NIMI_ELECTRON_APP_ASSET_PROTOCOL_REGISTRATION,
]);

function isSafeExternalUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

function jsonApiResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'content-security-policy': "sandbox; default-src 'none'",
      'x-content-type-options': 'nosniff',
    },
  });
}

async function handleNimiGlanceApi(pathname: string, request: Request): Promise<Response> {
  if (!backend) {
    return jsonApiResponse({ ok: false, error: 'Glance companion service is not running.' }, 503);
  }

  try {
    if (pathname === '/api/nimi-glance/config' && request.method === 'GET') {
      const current = await backend.readConfig();
      return jsonApiResponse({ ok: true, ...current });
    }

    if (pathname === '/api/nimi-glance/config/validate' && request.method === 'POST') {
      const body = (await request.json()) as { yaml?: unknown };
      if (typeof body?.yaml !== 'string') {
        return jsonApiResponse({ valid: false, error: 'Missing yaml string.' }, 400);
      }
      const result = await backend.validateConfig(body.yaml);
      return jsonApiResponse(result, result.valid ? 200 : 400);
    }

    if (pathname === '/api/nimi-glance/config' && request.method === 'POST') {
      const body = (await request.json()) as { yaml?: unknown };
      if (typeof body?.yaml !== 'string' || !body.yaml.trim()) {
        return jsonApiResponse({ ok: false, error: 'YAML configuration cannot be empty.' }, 400);
      }
      const saved = await backend.saveConfig(body.yaml);
      return jsonApiResponse(saved, 200);
    }

    if (pathname === '/api/nimi-glance/config/reset' && request.method === 'POST') {
      const saved = await backend.resetConfig();
      return jsonApiResponse(saved, 200);
    }

    if (pathname === '/api/nimi-glance/open-config-dir' && request.method === 'POST') {
      shell.showItemInFolder(backend.getConfigPath());
      return jsonApiResponse({ ok: true, configPath: backend.getConfigPath() });
    }

    return jsonApiResponse({ ok: false, error: 'Unknown Glance host API endpoint.' }, 404);
  } catch (error) {
    return jsonApiResponse(
      { ok: false, error: error instanceof Error ? error.message : 'Glance host API request failed.' },
      400,
    );
  }
}

void app.whenReady().then(async () => {
  if (process.platform === 'darwin' && !IS_PRODUCTION_BUNDLE && windowIcon) {
    app.dock?.setIcon(windowIcon);
  }

  backend = startGlanceBackend();

  registerNimiElectronAppBridge({
    chromeHost,
    appId: APP_ID,
    allowedRendererUrls,
    assetMediaPlatform: { protocol, webRequest: session.defaultSession.webRequest, webContents },
    ipcMain,
    onSessionInvalidated: resetAccountScopedRenderer,
  });

  const renderer = new URL(rendererUrl);
  protocol.handle(renderer.protocol.slice(0, -1), async (request) => {
    const url = new URL(request.url);
    if (url.host !== renderer.host) {
      return new Response(null, { status: 403 });
    }

    const origin = request.headers.get('origin');
    const isCrossSite = (origin && origin !== renderer.origin)
      || request.headers.get('sec-fetch-site') === 'cross-site';

    if (isNimiGlanceApiPath(url.pathname)) {
      if (isCrossSite) {
        return new Response(null, { status: 403 });
      }
      return handleNimiGlanceApi(url.pathname, request);
    }

    if (shouldProxyToGlance(url.pathname)) {
      if (isCrossSite) {
        return new Response(null, { status: 403 });
      }
      if (!backend) {
        return new Response('Glance companion service is not running.', { status: 503 });
      }
      try {
        return await backend.proxyRequest(url.pathname, url.search, request);
      } catch (error) {
        process.stderr.write(`[glance-proxy] ${error instanceof Error ? error.message : String(error)}\n`);
        return new Response('Glance companion service is temporarily unavailable.', { status: 503 });
      }
    }

    if (developmentRendererUrl) {
      return net.fetch(request, { bypassCustomProtocolHandlers: true });
    }

    const baseDir = path.join(appRoot, 'dist', 'renderer');
    const requestedPath = url.pathname === '/' ? '/index.html' : decodeURIComponent(url.pathname);
    const resolvedFile = path.resolve(baseDir, `.${requestedPath}`);
    if (!resolvedFile.startsWith(baseDir + path.sep) || !existsSync(resolvedFile)) {
      return new Response(null, { status: 404 });
    }
    return net.fetch(pathToFileURL(resolvedFile).href);
  });

  await createMainWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      if (!backend) {
        backend = startGlanceBackend();
      }
      void createMainWindow();
    }
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin' && !resettingRenderer && BrowserWindow.getAllWindows().length === 0) {
    app.quit();
  }
});

app.on('before-quit', () => {
  quitting = true;
  stopGlanceBackend();
});

async function createMainWindow(): Promise<void> {
  const renderer = new URL(rendererUrl);
  const win = new BrowserWindow({
    width: 1360,
    height: 860,
    minWidth: 520,
    minHeight: 600,
    title: 'Glance',
    icon: windowIcon,
    autoHideMenuBar: true,
    backgroundColor: '#151519',
    webPreferences: {
      preload: preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  chromeHost.bindWindow(win);

  win.webContents.setWindowOpenHandler(({ url }) => {
    if (isSafeExternalUrl(url)) {
      void shell.openExternal(url);
    }
    return { action: 'deny' };
  });

  win.webContents.on('will-navigate', (event, url) => {
    const parsed = safeParseUrl(url);
    if (
      !parsed
      || !isAllowedElectronRendererUrl(url, allowedRendererUrls)
      || shouldProxyToGlance(parsed.pathname)
      || isNimiGlanceApiPath(parsed.pathname)
    ) {
      event.preventDefault();
      if (parsed && parsed.origin !== renderer.origin && isSafeExternalUrl(url)) {
        void shell.openExternal(url);
      }
    }
  });

  win.webContents.on('will-frame-navigate', (event) => {
    if (event.isMainFrame || event.url === 'about:blank') {
      return;
    }
    const parsed = safeParseUrl(event.url);
    if (!parsed) {
      event.preventDefault();
      return;
    }
    const isSameOriginGlance = parsed.origin === renderer.origin
      && (parsed.pathname === GLANCE_PROXY_PREFIX || parsed.pathname.startsWith(`${GLANCE_PROXY_PREFIX}/`));
    if (!isSameOriginGlance) {
      event.preventDefault();
      if (parsed.origin !== renderer.origin && isSafeExternalUrl(event.url)) {
        void shell.openExternal(event.url);
      }
    }
  });

  try {
    await win.loadURL(rendererUrl);
  } catch (error) {
    if (!win.isDestroyed()) {
      throw error;
    }
  }
}

function safeParseUrl(rawUrl: string): URL | null {
  try {
    return new URL(rawUrl);
  } catch {
    return null;
  }
}

function readDevelopmentRendererUrl(): string {
  const flag = '--nimi-dev-renderer-url';
  const prefix = '--nimi-dev-renderer-url=';
  const hasDevelopmentRendererArgument = process.argv.some((value) => value === flag || value.startsWith(prefix));
  if (IS_PRODUCTION_BUNDLE && hasDevelopmentRendererArgument) {
    throw new Error('The production Electron bundle rejects --nimi-dev-renderer-url.');
  }
  if (process.argv.includes(flag)) {
    throw new Error('Nimi development renderer URL is missing.');
  }
  const values = process.argv.filter((value) => value.startsWith(prefix));
  if (values.length === 0) {
    return '';
  }
  if (values.length !== 1) {
    throw new Error('Nimi development renderer URL must be singular.');
  }
  const selected = values[0];
  if (!selected) {
    throw new Error('Nimi development renderer URL is missing.');
  }
  const raw = selected.slice(prefix.length);
  const parsed = new URL(raw);
  if (
    parsed.protocol !== 'http:'
    || !['127.0.0.1', 'localhost', '[::1]', '::1'].includes(parsed.hostname.toLowerCase())
    || !parsed.port
    || parsed.username
    || parsed.password
    || (parsed.pathname !== '/' && parsed.pathname !== '')
    || parsed.search
    || parsed.hash
  ) {
    throw new Error('Nimi development renderer URL must be exact loopback.');
  }
  return parsed.origin;
}
