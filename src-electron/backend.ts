import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { DEFAULT_GLANCE_YAML } from './default-config.js';

export const GLANCE_PROXY_PREFIX = '/__glance';
export const NIMI_GLANCE_API_PREFIX = '/api/nimi-glance/';
export const NIMI_READY_PREFIX = '__NIMI_GLANCE_READY__=';

const FORWARDED_REQUEST_HEADERS = [
  'accept',
  'accept-language',
  'content-type',
  'if-none-match',
  'if-modified-since',
] as const;

export interface GlancePageSummary {
  readonly title: string;
  readonly slug: string;
}

export interface GlanceConfigValidationResult {
  readonly valid: boolean;
  readonly error?: string;
  readonly pages?: readonly GlancePageSummary[];
}

export interface GlanceConfigSaveResult {
  readonly ok: boolean;
  readonly yaml: string;
  readonly configPath: string;
  readonly pages: readonly GlancePageSummary[];
}

export function shouldProxyToGlance(pathname: string): boolean {
  return pathname === GLANCE_PROXY_PREFIX || pathname.startsWith(`${GLANCE_PROXY_PREFIX}/`);
}

export function isNimiGlanceApiPath(pathname: string): boolean {
  return pathname.startsWith(NIMI_GLANCE_API_PREFIX);
}

export function stripGlanceProxyPrefix(pathname: string): string {
  if (pathname === GLANCE_PROXY_PREFIX || pathname === `${GLANCE_PROXY_PREFIX}/`) {
    return '/';
  }
  if (pathname.startsWith(`${GLANCE_PROXY_PREFIX}/`)) {
    return pathname.slice(GLANCE_PROXY_PREFIX.length);
  }
  return pathname;
}

export function extractThemeCookieHeader(cookieHeader: string | null): string | null {
  if (!cookieHeader) return null;
  for (const part of cookieHeader.split(';')) {
    const trimmed = part.trim();
    if (!trimmed.startsWith('theme=')) continue;
    const value = trimmed.slice('theme='.length).trim();
    if (/^[a-zA-Z0-9_-]{1,64}$/u.test(value)) {
      return `theme=${value}`;
    }
  }
  return null;
}

export function extractSafeThemeSetCookie(setCookie: string | null): string | null {
  if (!setCookie) return null;
  const match = setCookie.match(/^theme=([a-zA-Z0-9_-]{1,64})(?:;|$)/u);
  if (!match?.[1]) return null;
  return `theme=${match[1]}; Path=${GLANCE_PROXY_PREFIX}/; SameSite=Lax; Max-Age=63072000`;
}

export function parseReadyPortLine(line: string): number | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith(NIMI_READY_PREFIX)) {
    return null;
  }
  try {
    const payload = JSON.parse(trimmed.slice(NIMI_READY_PREFIX.length)) as { ready?: unknown };
    if (
      typeof payload.ready === 'number'
      && Number.isInteger(payload.ready)
      && payload.ready > 0
      && payload.ready <= 65535
    ) {
      return payload.ready;
    }
  } catch {
    return null;
  }
  return null;
}

const diskWriteQueues = new Map<string, Promise<unknown>>();

function normalizeCanonicalConfigPath(filePath: string): string {
  const resolved = path.resolve(filePath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export function enqueueConfigDiskWrite<T>(
  configPath: string,
  task: () => Promise<T>,
): Promise<T> {
  const key = normalizeCanonicalConfigPath(configPath);
  const previous = diskWriteQueues.get(key) ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(task);
  const cleanup = next.finally(() => {
    if (diskWriteQueues.get(key) === cleanup) {
      diskWriteQueues.delete(key);
    }
  });
  diskWriteQueues.set(key, cleanup);
  return next;
}

export async function ensureStarterGlanceConfig(
  configPath: string,
  starterYaml: string = DEFAULT_GLANCE_YAML,
): Promise<{ created: boolean; configPath: string }> {
  return enqueueConfigDiskWrite(configPath, async () => {
    await mkdir(path.dirname(configPath), { recursive: true, mode: 0o700 });
    if (existsSync(configPath)) {
      return { created: false, configPath };
    }
    const tempPath = `${configPath}.tmp.${randomUUID()}`;
    try {
      await writeFile(tempPath, starterYaml, { encoding: 'utf8', mode: 0o600 });
      try {
        await rename(tempPath, configPath);
      } catch {
        await writeFile(configPath, starterYaml, { encoding: 'utf8', mode: 0o600 });
        await rm(tempPath, { force: true });
      }
    } catch (error) {
      await rm(tempPath, { force: true }).catch(() => undefined);
      throw error;
    }
    return { created: true, configPath };
  });
}

async function writeConfigAtomicallyUnlocked(
  configPath: string,
  nextYaml: string,
): Promise<{ backupPath: string }> {
  const dir = path.dirname(configPath);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const backupPath = `${configPath}.bak`;
  const tempPath = `${configPath}.tmp.${randomUUID()}`;

  if (existsSync(configPath)) {
    await copyFile(configPath, backupPath);
  }

  try {
    await writeFile(tempPath, nextYaml, { encoding: 'utf8', mode: 0o600 });
    try {
      await rename(tempPath, configPath);
    } catch {
      // Windows fallback if fsnotify briefly holds a handle on configPath.
      await writeFile(configPath, nextYaml, { encoding: 'utf8', mode: 0o600 });
      await rm(tempPath, { force: true });
    }
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => undefined);
    throw error;
  }
  return { backupPath };
}

export async function atomicWriteConfigWithBackup(
  configPath: string,
  nextYaml: string,
): Promise<{ backupPath: string }> {
  return enqueueConfigDiskWrite(configPath, () => writeConfigAtomicallyUnlocked(configPath, nextYaml));
}

export class GlanceBackend {
  private child?: ChildProcessWithoutNullStreams;
  private readonly lifetime = new AbortController();
  private readonly hostKey = randomBytes(32).toString('hex');
  private readonly configDir: string;
  private readonly configPath: string;
  private readonly ready: Promise<number>;

  constructor(
    private readonly appRoot: string,
    userDataDir: string,
    private readonly packaged: boolean,
  ) {
    this.configDir = path.join(userDataDir, 'glance');
    this.configPath = path.join(this.configDir, 'glance.yml');
    this.ready = this.start();
    this.ready.catch(() => this.stop());
  }

  getConfigPath(): string {
    return this.configPath;
  }

  private resolveBinaryPath(): string {
    const exeName = process.platform === 'win32' ? 'glance.exe' : 'glance';
    if (this.packaged) {
      const resourcesDir = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath ?? this.appRoot;
      return path.join(resourcesDir, 'glance-backend', exeName);
    }
    return path.join(this.appRoot, '.nimi', 'local', 'backend', exeName);
  }

  private async start(): Promise<number> {
    await ensureStarterGlanceConfig(this.configPath);
    this.lifetime.signal.throwIfAborted();

    const binaryPath = this.resolveBinaryPath();
    if (!existsSync(binaryPath)) {
      throw new Error(`Glance Go companion binary not found at ${binaryPath}. Run pnpm run build:backend first.`);
    }

    const child = spawn(binaryPath, ['--config', this.configPath], {
      cwd: this.configDir,
      stdio: 'pipe',
      windowsHide: true,
      env: {
        HOME: process.env.HOME,
        USERPROFILE: process.env.USERPROFILE,
        SYSTEMROOT: process.env.SYSTEMROOT,
        TEMP: process.env.TEMP,
        TMPDIR: process.env.TMPDIR,
        PATH: process.env.PATH,
        HTTP_PROXY: process.env.HTTP_PROXY,
        HTTPS_PROXY: process.env.HTTPS_PROXY,
        NO_PROXY: process.env.NO_PROXY,
        GLANCE_NIMI_COMPANION: '1',
        GLANCE_NIMI_HOST_KEY: this.hostKey,
        GLANCE_NIMI_BASE_URL: GLANCE_PROXY_PREFIX,
      },
    });
    this.child = child;
    child.stderr.pipe(process.stderr, { end: false });

    return new Promise<number>((resolve, reject) => {
      let settled = false;
      const fail = (error: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        reject(error);
        this.stop();
      };

      const timeout = setTimeout(() => {
        fail(new Error('Glance companion backend startup timed out after 30s.'));
      }, 30_000);

      child.once('error', fail);
      child.once('exit', (code, signal) => {
        if (this.child === child) {
          this.child = undefined;
        }
        fail(new Error(`Glance companion backend exited unexpectedly (${signal || `code ${String(code)}`}).`));
      });

      let buffered = '';
      child.stdout.on('data', (chunk: Buffer) => {
        if (settled) return;
        buffered += chunk.toString('utf8');
        let newlineIdx: number;
        while ((newlineIdx = buffered.indexOf('\n')) !== -1) {
          const line = buffered.slice(0, newlineIdx);
          buffered = buffered.slice(newlineIdx + 1);
          const port = parseReadyPortLine(line);
          if (port !== null) {
            settled = true;
            clearTimeout(timeout);
            resolve(port);
            return;
          }
        }
      });
    });
  }

  async waitForPort(): Promise<number> {
    return this.ready;
  }

  async readConfig(): Promise<{ yaml: string; configPath: string }> {
    await ensureStarterGlanceConfig(this.configPath);
    const yaml = await readFile(this.configPath, 'utf8');
    return { yaml, configPath: this.configPath };
  }

  async validateConfig(yamlContent: string): Promise<GlanceConfigValidationResult> {
    const port = await this.ready;
    const response = await fetch(`http://127.0.0.1:${port}/api/nimi-validate`, {
      method: 'POST',
      headers: {
        'content-type': 'text/yaml; charset=utf-8',
        'x-nimi-host-key': this.hostKey,
      },
      body: yamlContent,
      signal: this.lifetime.signal,
    });
    const parsed = (await response.json()) as GlanceConfigValidationResult;
    return parsed;
  }

  async saveConfig(yamlContent: string): Promise<GlanceConfigSaveResult> {
    return enqueueConfigDiskWrite(this.configPath, async () => {
      const validation = await this.validateConfig(yamlContent);
      if (!validation.valid) {
        throw new Error(validation.error || 'Invalid Glance YAML configuration.');
      }

      await writeConfigAtomicallyUnlocked(this.configPath, yamlContent);

      const port = await this.ready;
      const reloadResponse = await fetch(`http://127.0.0.1:${port}/api/nimi-reload`, {
        method: 'POST',
        headers: {
          'x-nimi-host-key': this.hostKey,
        },
        signal: this.lifetime.signal,
      });
      const reloadPayload = (await reloadResponse.json()) as {
        ok?: boolean;
        error?: string;
        pages?: GlancePageSummary[];
      };
      if (!reloadResponse.ok || !reloadPayload.ok) {
        throw new Error(reloadPayload.error || 'Failed to reload Glance configuration.');
      }

      return {
        ok: true,
        yaml: yamlContent,
        configPath: this.configPath,
        pages: reloadPayload.pages ?? validation.pages ?? [],
      };
    });
  }

  async resetConfig(): Promise<GlanceConfigSaveResult> {
    return this.saveConfig(DEFAULT_GLANCE_YAML);
  }

  async proxyRequest(pathname: string, search: string, request: Request): Promise<Response> {
    const port = await this.ready;
    const signal = AbortSignal.any([request.signal, this.lifetime.signal]);
    signal.throwIfAborted();

    const upstreamPath = stripGlanceProxyPrefix(pathname);
    const targetUrl = new URL(`http://127.0.0.1:${port}`);
    targetUrl.pathname = upstreamPath;
    targetUrl.search = search;

    const headers = new Headers();
    for (const name of FORWARDED_REQUEST_HEADERS) {
      const value = request.headers.get(name);
      if (value) {
        headers.set(name, value);
      }
    }
    const themeCookie = extractThemeCookieHeader(request.headers.get('cookie'));
    if (themeCookie) {
      headers.set('cookie', themeCookie);
    }
    headers.set('x-nimi-host-key', this.hostKey);

    const hasBody = request.method !== 'GET' && request.method !== 'HEAD';
    const upstream = await fetch(targetUrl, {
      method: request.method,
      headers,
      ...(hasBody ? { body: request.body, duplex: 'half' } : {}),
      signal,
      redirect: 'manual',
    } as RequestInit);

    const responseHeaders = new Headers(upstream.headers);
    const rawSetCookie = responseHeaders.get('set-cookie');
    responseHeaders.delete('set-cookie');
    if (upstreamPath.startsWith('/api/set-theme/')) {
      const safeThemeCookie = extractSafeThemeSetCookie(rawSetCookie);
      if (safeThemeCookie) {
        responseHeaders.set('set-cookie', safeThemeCookie);
      }
    }
    responseHeaders.delete('content-encoding');
    responseHeaders.delete('content-length');
    responseHeaders.delete('transfer-encoding');
    responseHeaders.set('x-content-type-options', 'nosniff');

    return new Response(upstream.body, {
      status: upstream.status,
      headers: responseHeaders,
    });
  }

  isStopped(): boolean {
    return this.lifetime.signal.aborted;
  }

  stop(): void {
    if (this.lifetime.signal.aborted) {
      return;
    }
    this.lifetime.abort();
    const child = this.child;
    this.child = undefined;
    if (child && !child.killed) {
      child.kill();
    }
  }
}
