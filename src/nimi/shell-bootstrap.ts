import type {
  NimiAppSessionSnapshot,
  NimiScopeChangeReason,
} from '@nimiplatform/app-shell';
import { registerNimiShellElements } from '@nimiplatform/app-shell/runtime';

export interface NimiScopeLike {
  readonly signal?: AbortSignal;
  readonly viewKey?: string | null;
}

export interface NimiScopeChangeDetail {
  readonly scope: NimiScopeLike | null;
  readonly viewKey?: string | null;
  readonly retained?: boolean;
  readonly reason?: NimiScopeChangeReason | string;
  readonly reasonCode?: string;
  readonly revocationLatched?: boolean;
}

export type GlanceLifecyclePhase = 'idle' | 'connected' | 'disconnected' | 'signed-out' | 'revoked';

export interface GlanceScopeLifecycleState {
  readonly phase: GlanceLifecyclePhase;
  readonly viewKey: string | null;
  readonly revocationLatched: boolean;
}

export interface GlanceStateChangeEvent {
  readonly snapshot: NimiAppSessionSnapshot;
  readonly viewKey: string | null;
  readonly revocationLatched: boolean;
  readonly phase: GlanceLifecyclePhase;
}

export interface GlanceScopeLifecycleHandlers {
  readonly onConnected?: (detail: NimiScopeChangeDetail) => void;
  readonly onTransientDisconnect?: (detail: NimiScopeChangeDetail) => void;
  readonly onSignedOut?: (detail: NimiScopeChangeDetail) => void;
  readonly onAccountRevoked?: (detail: NimiScopeChangeDetail) => void;
  readonly onStateChange?: (event: GlanceStateChangeEvent) => void;
}

export interface GlanceScopeLifecycleController {
  readonly getState: () => GlanceScopeLifecycleState;
  readonly destroy: () => void;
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

/** Stop a pending briefing on disconnect without discarding a local YAML edit. */
export function createGlanceScopeLifecycleController(
  shellElement: EventTarget | null,
  handlers: GlanceScopeLifecycleHandlers,
): GlanceScopeLifecycleController {
  let state: GlanceScopeLifecycleState = { phase: 'idle', viewKey: null, revocationLatched: false };
  const getState = () => state;
  if (!shellElement) return { getState, destroy: () => undefined };
  const shell = shellElement as EventTarget & { readonly snapshot?: NimiAppSessionSnapshot };
  let previous: NimiAppSessionSnapshot | undefined;
  const sync = () => {
    const snapshot = shell.snapshot;
    if (!snapshot) return;
    const { identity, revoked, issue, view } = snapshot;
    const scope = revoked ? null : view?.scope ?? null;
    const viewKey = revoked ? null : view?.viewKey ?? null;
    const phase = revoked ? 'revoked' : identity.status === 'signed-out' ? 'signed-out'
      : scope ? 'connected' : 'disconnected';
    const replaced = previous?.identity.status === 'signed-in' && identity.status === 'signed-in'
      && previous.identity.viewKey !== identity.viewKey;
    const before = state;
    if (previous && !replaced && phase === before.phase && viewKey === before.viewKey &&
        previous.view?.scope === view?.scope) return;
    previous = snapshot;
    state = { phase, viewKey, revocationLatched: revoked };
    handlers.onStateChange?.({ snapshot, ...state });
    if (revoked) {
      handlers.onAccountRevoked?.({ scope: null, viewKey: null, reason: 'revoked', revocationLatched: true,
        ...(issue?.reasonCode ? { reasonCode: issue.reasonCode } : {}) });
      return;
    }
    if (phase === 'signed-out' || replaced) {
      const notify = handlers.onSignedOut ?? handlers.onAccountRevoked;
      notify?.({ scope: null, viewKey: null, retained: false, reason: 'signed-out' });
    }
    if (scope) {
      handlers.onConnected?.({ scope, viewKey, reason: 'connected', retained: before.viewKey === viewKey });
    } else if (phase === 'disconnected' && before.phase === 'connected') {
      handlers.onTransientDisconnect?.({ scope, viewKey, reason: 'transient-disconnect', retained: view !== null });
    }
  };
  shell.addEventListener('nimi:ready', sync);
  shell.addEventListener('nimi:state-change', sync);
  sync();
  return {
    getState,
    destroy() {
      shell.removeEventListener('nimi:ready', sync);
      shell.removeEventListener('nimi:state-change', sync);
    },
  };
}

export function attachGlanceScopeLifecycle(
  shellElement: EventTarget | null,
  handlers: GlanceScopeLifecycleHandlers,
): () => void {
  return createGlanceScopeLifecycleController(shellElement, handlers).destroy;
}
