export interface DestroyableWindow {
  destroy(): void;
}

export interface GlanceSessionResetDeps {
  readonly isQuitting: () => boolean;
  readonly setResettingRenderer: (value: boolean) => void;
  readonly stopBackend: () => void;
  readonly restartBackend: () => void;
  readonly getWindows: () => readonly DestroyableWindow[];
  readonly createMainWindow: () => Promise<void>;
  readonly onError?: (error: unknown) => void;
}

/**
 * Creates the unconditional Desktop `onSessionInvalidated` handler.
 *
 * Contract:
 * - ZERO `cause.retryable` inspection or retention — every invalidation executes full teardown.
 * - Cleanly stops the running Go companion backend immediately (retiring its host key
 *   and aborting in-flight proxy requests).
 * - Destroys all account-scoped BrowserWindows; when not quitting and windows were open,
 *   starts a fresh Go companion backend and opens a clean guest-preview window.
 */
export function createAccountScopedSessionResetter(
  deps: GlanceSessionResetDeps,
): (_cause?: unknown) => void {
  let activeResetCount = 0;

  return (_cause?: unknown): void => {
    deps.stopBackend();

    if (deps.isQuitting()) {
      return;
    }

    const windows = deps.getWindows();
    if (windows.length === 0) {
      return;
    }

    activeResetCount += 1;
    deps.setResettingRenderer(true);
    try {
      for (const win of windows) {
        win.destroy();
      }
      deps.restartBackend();
      void deps.createMainWindow()
        .catch((error: unknown) => {
          deps.onError?.(error);
        })
        .finally(() => {
          activeResetCount = Math.max(0, activeResetCount - 1);
          if (activeResetCount === 0) {
            deps.setResettingRenderer(false);
          }
        });
    } catch (error) {
      activeResetCount = Math.max(0, activeResetCount - 1);
      if (activeResetCount === 0) {
        deps.setResettingRenderer(false);
      }
      deps.onError?.(error);
    }
  };
}
