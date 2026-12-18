import { registerNimiShellElements } from '@nimiplatform/app-shell/runtime';

export interface NimiScopeChangeDetail {
  readonly scope: { readonly signal?: AbortSignal } | null;
  readonly viewKey?: string | null;
  readonly retained?: boolean;
  readonly reason?: string;
}

export interface GlanceScopeLifecycleHandlers {
  readonly onConnected?: (detail: NimiScopeChangeDetail) => void;
  readonly onTransientDisconnect?: (detail: NimiScopeChangeDetail) => void;
  readonly onAccountRevoked?: (detail: NimiScopeChangeDetail) => void;
}

let initialized = false;

/**
 * Registers the native `<nimi-shell>` and `<nimi-model-pill>` custom elements once
 * and injects `#nimi-shell-bootstrap` in production Electron bundles when Vite did not
 * pre-inject it during dev serve. Passive startup only — never opens Nimi Center or
 * clears Glance dashboard state.
 */
export function initNimiShellForNativeRenderer(): void {
  if (initialized || typeof document === 'undefined') {
    return;
  }
  initialized = true;

  if (
    !document.getElementById('nimi-shell-bootstrap')
    && typeof __NIMI_APP_SHELL_BOOTSTRAP__ !== 'undefined'
  ) {
    const script = document.createElement('script');
    script.type = 'application/json';
    script.id = 'nimi-shell-bootstrap';
    script.textContent = JSON.stringify(__NIMI_APP_SHELL_BOOTSTRAP__);
    document.head.appendChild(script);
  }

  registerNimiShellElements();
}

/**
 * Attaches passive lifecycle handling to `<nimi-shell>`.
 *
 * CRITICAL SOP RULE:
 * - Transient `nimi:scope-change({ scope: null })` (with `retained !== false`)
 *   MUST NOT wipe user dashboard state, YAML drafts, or generated briefings.
 * - Only genuine sign-out / revocation (`retained === false` and reason `'signed-out'`
 *   or `'revoked'`, or explicit `nimi:revoked`) triggers `onAccountRevoked`.
 */
export function attachGlanceScopeLifecycle(
  shellElement: EventTarget | null,
  handlers: GlanceScopeLifecycleHandlers,
): () => void {
  if (!shellElement) {
    return () => undefined;
  }

  const handleScopeChange = (event: Event): void => {
    const detail = (event as CustomEvent<NimiScopeChangeDetail>).detail;
    if (!detail) return;

    if (detail.scope) {
      handlers.onConnected?.(detail);
      return;
    }

    const isGenuineRevocation = detail.retained === false
      && (detail.reason === 'signed-out' || detail.reason === 'revoked');

    if (isGenuineRevocation) {
      handlers.onAccountRevoked?.(detail);
      return;
    }

    // Transient disconnect or manual disconnect: preserve user workspace untouched.
    handlers.onTransientDisconnect?.(detail);
  };

  const handleRevoked = (): void => {
    handlers.onAccountRevoked?.({
      scope: null,
      retained: false,
      reason: 'revoked',
    });
  };

  shellElement.addEventListener('nimi:scope-change', handleScopeChange);
  shellElement.addEventListener('nimi:revoked', handleRevoked);

  return () => {
    shellElement.removeEventListener('nimi:scope-change', handleScopeChange);
    shellElement.removeEventListener('nimi:revoked', handleRevoked);
  };
}
