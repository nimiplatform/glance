export interface GlancePageRef {
  readonly title: string;
  readonly slug: string;
}

export interface GlanceConfigPayload {
  readonly ok: boolean;
  readonly yaml: string;
  readonly configPath: string;
  readonly error?: string;
}

export interface GlanceValidatePayload {
  readonly valid: boolean;
  readonly error?: string;
  readonly pages?: readonly GlancePageRef[];
}

export interface GlanceSavePayload {
  readonly ok: boolean;
  readonly yaml?: string;
  readonly configPath?: string;
  readonly pages?: readonly GlancePageRef[];
  readonly error?: string;
}

export async function fetchGlanceConfig(): Promise<GlanceConfigPayload> {
  const response = await fetch('/api/nimi-glance/config', {
    method: 'GET',
    headers: { accept: 'application/json' },
  });
  return (await response.json()) as GlanceConfigPayload;
}

export async function validateGlanceConfig(yaml: string): Promise<GlanceValidatePayload> {
  const response = await fetch('/api/nimi-glance/config/validate', {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ yaml }),
  });
  return (await response.json()) as GlanceValidatePayload;
}

export async function saveGlanceConfig(yaml: string): Promise<GlanceSavePayload> {
  const response = await fetch('/api/nimi-glance/config', {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ yaml }),
  });
  return (await response.json()) as GlanceSavePayload;
}

export async function resetGlanceConfig(): Promise<GlanceSavePayload> {
  const response = await fetch('/api/nimi-glance/config/reset', {
    method: 'POST',
    headers: { accept: 'application/json' },
  });
  return (await response.json()) as GlanceSavePayload;
}

export async function revealGlanceConfigFile(): Promise<void> {
  await fetch('/api/nimi-glance/open-config-dir', {
    method: 'POST',
    headers: { accept: 'application/json' },
  });
}
