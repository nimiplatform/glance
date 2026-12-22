import type {
  NimiAppSessionSnapshot,
  NimiScopeChangeReason,
} from '@nimiplatform/app-shell';
import { registerNimiShellElements } from '@nimiplatform/app-shell/runtime';

export const REVOCATION_REASON_CODES: ReadonlySet<string> = new Set([
  'RUNTIME_CLIENT_SOURCE_PAUSED',
  'RUNTIME_CLIENT_NOT_ADMITTED',
  'SOURCE_NOT_ALLOWED',
  'RUNTIME_CLIENT_CONTEXT_INVALID',
  'PRIMARY_RUNTIME_BINDING_CHANGED',
  'RUNTIME_CLIENT_SOURCE_CHANGED',
]);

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

export function isRevocationReasonCode(reasonCode: string | null | undefined): boolean {
  return typeof reasonCode === 'string' && REVOCATION_REASON_CODES.has(reasonCode);
}

export function isSnapshotRevoked(snapshot: NimiAppSessionSnapshot | null | undefined): boolean {
  if (!snapshot) return false;
  return Boolean(snapshot.pendingRevocation) || isRevocationReasonCode(snapshot.issue?.reasonCode);
}

/**
 * Only an explicit user sign-out (`runtime.status === 'disconnected'` and
 * `runtime.reason === 'signed-out'`) with `pendingRevocation === false` and no
 * revocation `issue.reasonCode` may clear an active `revocationLatched` latch.
 */
export function isExplicitSignedOutSnapshot(snapshot: NimiAppSessionSnapshot | null | undefined): boolean {
  if (!snapshot) return false;
  return snapshot.runtime.status === 'disconnected'
    && snapshot.runtime.reason === 'signed-out'
    && !snapshot.pendingRevocation
    && !isRevocationReasonCode(snapshot.issue?.reasonCode);
}

/**
 * Unified `viewKey` precedence for `@nimiplatform/app-shell@0.27.0`:
 * `ev.detail.viewKey ?? snapshot?.webView?.viewKey ?? scope?.viewKey ?? null`.
 * Never compares `scope.viewKey` (`connection-*`) against `webView.viewKey` or `identity.viewKey`.
 */
export function resolveUnifiedViewKey(
  detailViewKey: string | null | undefined,
  snapshot: NimiAppSessionSnapshot | null | undefined,
  scope: NimiScopeLike | null | undefined,
): string | null {
  return detailViewKey ?? snapshot?.webView?.viewKey ?? scope?.viewKey ?? null;
}

function readShellSnapshot(shellElement: EventTarget | null): NimiAppSessionSnapshot | null {
  if (!shellElement || typeof shellElement !== 'object') {
    return null;
  }
  const maybeSnapshot = (shellElement as { snapshot?: unknown }).snapshot;
  if (
    maybeSnapshot
    && typeof maybeSnapshot === 'object'
    && 'identity' in maybeSnapshot
    && 'runtime' in maybeSnapshot
  ) {
    return maybeSnapshot as NimiAppSessionSnapshot;
  }
  return null;
}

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
 * Attaches passive `@nimiplatform/app-shell@0.27.0` lifecycle handling to `<nimi-shell>`.
 *
 * Rules enforced:
 * 1. Unified `viewKey` precedence (`ev.detail.viewKey ?? snapshot?.webView?.viewKey ?? scope?.viewKey ?? null`).
 * 2. Revocation-first (`snapshot.pendingRevocation` + all 6 canonical `REVOCATION_REASON_CODES`).
 * 3. Preserves active `revocationLatched` on non-explicit `identity.status === 'signed-out'`
 *    (same-tick unexpected sign-out where `runtime.reason !== 'signed-out'`), and ONLY clears
 *    `revocationLatched` on explicit `runtime.reason === 'signed-out'` (with `pendingRevocation === false`
 *    and no revocation `issue.reasonCode`) or on a fresh healthy connected session.
 * 4. Desktop `webView === null` is handled consistently across `nimi:scope-change` and
 *    same-tick `nimi:state-change` without wiping local dashboard state or YAML drafts.
 */
export function createGlanceScopeLifecycleController(
  shellElement: EventTarget | null,
  handlers: GlanceScopeLifecycleHandlers,
): GlanceScopeLifecycleController {
  let phase: GlanceLifecyclePhase = 'idle';
  let activeViewKey: string | null = null;
  let revocationLatched = false;
  let lastSnapshot: NimiAppSessionSnapshot | null = readShellSnapshot(shellElement);

  if (lastSnapshot) {
    if (isSnapshotRevoked(lastSnapshot)) {
      revocationLatched = true;
      phase = 'revoked';
      activeViewKey = null;
    } else if (lastSnapshot.runtime.status === 'connected') {
      phase = 'connected';
      activeViewKey = resolveUnifiedViewKey(undefined, lastSnapshot, lastSnapshot.runtime.scope);
    } else if (lastSnapshot.identity.status === 'signed-out') {
      phase = 'signed-out';
      activeViewKey = null;
    } else {
      phase = 'disconnected';
      activeViewKey = resolveUnifiedViewKey(undefined, lastSnapshot, null);
    }
  }

  if (!shellElement) {
    return {
      getState: () => ({ phase, viewKey: activeViewKey, revocationLatched }),
      destroy: () => undefined,
    };
  }

  const notifySignedOut = (detail: NimiScopeChangeDetail): void => {
    if (handlers.onSignedOut) {
      handlers.onSignedOut(detail);
    } else {
      handlers.onAccountRevoked?.(detail);
    }
  };

  const handleRevoked = (event: Event): void => {
    const detail = (event as CustomEvent<{ readonly reasonCode?: string }>).detail;
    revocationLatched = true;
    activeViewKey = null;
    phase = 'revoked';
    handlers.onAccountRevoked?.({
      scope: null,
      viewKey: null,
      retained: false,
      reason: 'revoked',
      reasonCode: detail?.reasonCode,
      revocationLatched: true,
    });
  };

  const handleScopeChange = (event: Event): void => {
    const detail = (event as CustomEvent<NimiScopeChangeDetail>).detail;
    if (!detail) return;

    const snapshot = readShellSnapshot(shellElement) ?? lastSnapshot;
    const unifiedViewKey = resolveUnifiedViewKey(detail.viewKey, snapshot, detail.scope);
    const snapshotRevoked = isSnapshotRevoked(snapshot);
    const explicitSignedOut = isExplicitSignedOutSnapshot(snapshot);

    // 1. Revocation-first
    if (detail.reason === 'revoked' || snapshotRevoked) {
      revocationLatched = true;
      activeViewKey = null;
      phase = 'revoked';
      handlers.onAccountRevoked?.({
        ...detail,
        scope: null,
        viewKey: null,
        retained: false,
        reason: 'revoked',
        reasonCode: detail.reasonCode ?? snapshot?.issue?.reasonCode,
        revocationLatched: true,
      });
      return;
    }

    // 2. Healthy connected scope
    if (detail.scope) {
      revocationLatched = false;
      activeViewKey = unifiedViewKey;
      phase = 'connected';
      handlers.onConnected?.({
        ...detail,
        viewKey: unifiedViewKey,
        revocationLatched: false,
      });
      return;
    }

    // 3. Explicit signed-out snapshot clears revocationLatched
    if (explicitSignedOut) {
      revocationLatched = false;
      activeViewKey = null;
      phase = 'signed-out';
      notifySignedOut({
        ...detail,
        scope: null,
        viewKey: null,
        retained: false,
        reason: 'signed-out',
        revocationLatched: false,
      });
      return;
    }

    // 4. Preserve active revocationLatched on any non-explicit sign-out or scope drop
    if (revocationLatched) {
      activeViewKey = null;
      phase = 'revoked';
      handlers.onAccountRevoked?.({
        ...detail,
        scope: null,
        viewKey: null,
        retained: false,
        reason: 'revoked',
        revocationLatched: true,
      });
      return;
    }

    // 5. Clean signed-out without active revocation latch
    if (detail.reason === 'signed-out' && detail.retained === false) {
      activeViewKey = null;
      phase = 'signed-out';
      notifySignedOut({
        ...detail,
        scope: null,
        viewKey: null,
        retained: false,
        reason: 'signed-out',
        revocationLatched: false,
      });
      return;
    }

    // 6. Transient disconnect / manual disconnect / Desktop webView===null session-changed:
    //    preserve user dashboard state, YAML drafts, and generated briefings.
    activeViewKey = unifiedViewKey;
    phase = 'disconnected';
    handlers.onTransientDisconnect?.({
      ...detail,
      viewKey: unifiedViewKey,
      revocationLatched: false,
    });
  };

  const handleStateChange = (event: Event): void => {
    const detail = (event as CustomEvent<{ readonly snapshot?: NimiAppSessionSnapshot }>).detail;
    const snapshot = detail?.snapshot ?? readShellSnapshot(shellElement);
    if (!snapshot) return;

    lastSnapshot = snapshot;
    const runtimeScope = snapshot.runtime.status === 'connected' ? snapshot.runtime.scope : null;
    const unifiedViewKey = resolveUnifiedViewKey(undefined, snapshot, runtimeScope);

    // 1. Revocation-first (`pendingRevocation` + all 6 canonical `REVOCATION_REASON_CODES`)
    if (isSnapshotRevoked(snapshot)) {
      revocationLatched = true;
      activeViewKey = null;
      phase = 'revoked';
      handlers.onAccountRevoked?.({
        scope: null,
        viewKey: null,
        retained: false,
        reason: 'revoked',
        reasonCode: snapshot.issue?.reasonCode,
        revocationLatched: true,
      });
      handlers.onStateChange?.({
        snapshot,
        viewKey: null,
        revocationLatched: true,
        phase,
      });
      return;
    }

    // 2. Explicit `runtime.reason === 'signed-out'` (with pendingRevocation===false & no revocation issue)
    if (isExplicitSignedOutSnapshot(snapshot)) {
      revocationLatched = false;
      activeViewKey = null;
      phase = 'signed-out';
      notifySignedOut({
        scope: null,
        viewKey: null,
        retained: false,
        reason: 'signed-out',
        revocationLatched: false,
      });
      handlers.onStateChange?.({
        snapshot,
        viewKey: null,
        revocationLatched: false,
        phase,
      });
      return;
    }

    // 3. Non-explicit `identity.status === 'signed-out'` (same-tick unexpected sign-out where
    //    `runtime.reason !== 'signed-out'`): MUST preserve active `revocationLatched`!
    if (snapshot.identity.status === 'signed-out') {
      activeViewKey = null;
      if (revocationLatched) {
        phase = 'revoked';
        handlers.onAccountRevoked?.({
          scope: null,
          viewKey: null,
          retained: false,
          reason: 'revoked',
          revocationLatched: true,
        });
      } else {
        phase = 'signed-out';
        notifySignedOut({
          scope: null,
          viewKey: null,
          retained: false,
          reason: 'signed-out',
          revocationLatched: false,
        });
      }
      handlers.onStateChange?.({
        snapshot,
        viewKey: null,
        revocationLatched,
        phase,
      });
      return;
    }

    // 4. Fresh healthy connected runtime session
    if (snapshot.identity.status === 'signed-in' && snapshot.runtime.status === 'connected') {
      revocationLatched = false;
      activeViewKey = unifiedViewKey;
      phase = 'connected';
      handlers.onStateChange?.({
        snapshot,
        viewKey: unifiedViewKey,
        revocationLatched: false,
        phase,
      });
      return;
    }

    // 5. Disconnected / recovering / connecting (including Desktop `webView === null`)
    if (revocationLatched) {
      activeViewKey = null;
      phase = 'revoked';
      handlers.onStateChange?.({
        snapshot,
        viewKey: null,
        revocationLatched: true,
        phase,
      });
      return;
    }

    activeViewKey = unifiedViewKey;
    phase = 'disconnected';
    handlers.onStateChange?.({
      snapshot,
      viewKey: unifiedViewKey,
      revocationLatched: false,
      phase,
    });
  };

  shellElement.addEventListener('nimi:revoked', handleRevoked);
  shellElement.addEventListener('nimi:scope-change', handleScopeChange);
  shellElement.addEventListener('nimi:state-change', handleStateChange);

  return {
    getState: () => ({ phase, viewKey: activeViewKey, revocationLatched }),
    destroy: () => {
      shellElement.removeEventListener('nimi:revoked', handleRevoked);
      shellElement.removeEventListener('nimi:scope-change', handleScopeChange);
      shellElement.removeEventListener('nimi:state-change', handleStateChange);
    },
  };
}

export function attachGlanceScopeLifecycle(
  shellElement: EventTarget | null,
  handlers: GlanceScopeLifecycleHandlers,
): () => void {
  return createGlanceScopeLifecycleController(shellElement, handlers).destroy;
}
