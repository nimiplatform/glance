import {
  BRIEFING_SLOT_ID,
  runGlanceAiStream,
  type GlanceAiMode,
} from '../nimi/briefing.js';
import {
  fetchGlanceConfig,
  resetGlanceConfig,
  revealGlanceConfigFile,
  saveGlanceConfig,
  validateGlanceConfig,
} from '../nimi/config-api.js';
import {
  readDashboardSnapshotFromDocument,
  readThemeTokensFromDocument,
  type GlanceThemeTokens,
} from '../nimi/dashboard-reader.js';
import { attachGlanceScopeLifecycle } from '../nimi/shell-bootstrap.js';

const SPARK_ICON_SVG = `<svg class="glance-ai-trigger-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
  <path d="M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9L12 3z"/>
  <path d="M19 15l.9 2.1L22 18l-2.1.9L19 21l-.9-2.1L16 18l2.1-.9L19 15z"/>
</svg>`;

const YAML_QUICK_PROMPTS = [
  {
    label: 'AI RSS + World Clocks',
    prompt: 'Add an AI research RSS widget and Tokyo/San Francisco/London world clocks to Home.',
  },
  {
    label: 'Markets & Crypto',
    prompt: 'Add a Markets widget tracking QQQ, SPY, BTC-USD, ETH-USD, and NVDA.',
  },
  {
    label: 'GitHub Releases',
    prompt: 'Add a GitHub Releases widget tracking glanceapp/glance, golang/go, and electron/electron.',
  },
] as const;

export interface GlanceOverlayController {
  readonly openDrawer: (mode?: GlanceAiMode) => void;
  readonly closeDrawer: () => void;
  readonly getMode: () => GlanceAiMode;
  readonly getBriefingText: () => string;
  readonly getYamlDraft: () => string;
  readonly destroy: () => void;
}

function applyThemeTokens(tokens: GlanceThemeTokens): void {
  const root = document.documentElement;
  root.style.setProperty('--glance-bg', tokens.background);
  root.style.setProperty('--glance-widget-bg', tokens.widgetBackground);
  root.style.setProperty('--glance-border', tokens.border);
  root.style.setProperty('--glance-primary', tokens.primary);
  root.style.setProperty('--glance-text-highlight', tokens.textHighlight);
  root.style.setProperty('--glance-text-paragraph', tokens.textParagraph);
  root.style.setProperty('--glance-text-base', tokens.textBase);
  root.style.setProperty('--glance-text-subdue', tokens.textSubdue);
  root.style.setProperty('--glance-separator', tokens.separator);
  root.setAttribute('data-scheme', tokens.scheme);
}

/**
 * Safely renders lightweight markdown prose (headings, bullets, fenced code blocks,
 * paragraphs) into DOM nodes without ever assigning untrusted raw HTML.
 */
function renderSafeMarkdownInto(container: HTMLElement, text: string, emptyHint: string): void {
  container.replaceChildren();
  const trimmed = text.trim();
  if (!trimmed) {
    const p = document.createElement('p');
    p.className = 'glance-ai-output-empty';
    p.textContent = emptyHint;
    container.appendChild(p);
    return;
  }

  const lines = trimmed.split(/\r?\n/u);
  let activeList: HTMLUListElement | null = null;
  let inCodeBlock = false;
  let codeLines: string[] = [];

  const flushList = (): void => {
    activeList = null;
  };

  for (const rawLine of lines) {
    if (rawLine.trim().startsWith('```')) {
      flushList();
      if (inCodeBlock) {
        const pre = document.createElement('pre');
        pre.textContent = codeLines.join('\n');
        container.appendChild(pre);
        codeLines = [];
        inCodeBlock = false;
      } else {
        inCodeBlock = true;
      }
      continue;
    }

    if (inCodeBlock) {
      codeLines.push(rawLine);
      continue;
    }

    const line = rawLine.trim();
    if (!line) {
      flushList();
      continue;
    }

    const headingMatch = line.match(/^#{1,4}\s+(.+)$/u);
    if (headingMatch?.[1]) {
      flushList();
      const h = document.createElement('h4');
      h.textContent = headingMatch[1].replace(/\*\*/gu, '');
      container.appendChild(h);
      continue;
    }

    const bulletMatch = line.match(/^[-*•]\s+(.+)$/u);
    if (bulletMatch?.[1]) {
      if (!activeList) {
        activeList = document.createElement('ul');
        container.appendChild(activeList);
      }
      const li = document.createElement('li');
      li.textContent = bulletMatch[1].replace(/\*\*/gu, '');
      activeList.appendChild(li);
      continue;
    }

    flushList();
    const p = document.createElement('p');
    p.textContent = line.replace(/\*\*/gu, '');
    container.appendChild(p);
  }

  if (inCodeBlock && codeLines.length > 0) {
    const pre = document.createElement('pre');
    pre.textContent = codeLines.join('\n');
    container.appendChild(pre);
  }
}

export function mountGlanceOverlayApp(
  mountPoint: HTMLElement,
  options: {
    readonly skipIframeBoot?: boolean;
    readonly requireRuntime?: Parameters<typeof runGlanceAiStream>[0]['requireRuntime'];
  } = {},
): GlanceOverlayController {
  mountPoint.replaceChildren();

  const root = document.createElement('div');
  root.className = 'glance-shell-root';

  const iframe = document.createElement('iframe');
  iframe.className = 'glance-viewport';
  iframe.dataset.testid = 'glance-viewport';
  iframe.title = 'Glance Dashboard';
  if (!options.skipIframeBoot) {
    iframe.src = '/__glance/';
  }

  const bootOverlay = document.createElement('div');
  bootOverlay.className = 'glance-boot-overlay';
  if (options.skipIframeBoot) {
    bootOverlay.classList.add('is-hidden');
  }
  const spinner = document.createElement('div');
  spinner.className = 'glance-boot-spinner';
  const bootText = document.createElement('span');
  bootText.textContent = 'Starting Glance…';
  bootOverlay.append(spinner, bootText);

  // Subtle floating trigger button (single non-intrusive entry point)
  const triggerBtn = document.createElement('button');
  triggerBtn.type = 'button';
  triggerBtn.className = 'glance-ai-trigger';
  triggerBtn.dataset.testid = 'nimi-glance-ai-btn';
  triggerBtn.setAttribute('aria-label', 'Open Glance AI Briefing and YAML Builder');
  triggerBtn.setAttribute('aria-expanded', 'false');
  triggerBtn.innerHTML = `${SPARK_ICON_SVG}<span>Briefing</span>`;

  // Drawer backdrop + slide-over panel
  const backdrop = document.createElement('div');
  backdrop.className = 'glance-ai-backdrop';

  const drawer = document.createElement('aside');
  drawer.className = 'glance-ai-drawer';
  drawer.dataset.testid = 'nimi-glance-ai-drawer';
  drawer.setAttribute('aria-label', 'Glance AI Briefing and YAML Widget Builder');
  drawer.setAttribute('aria-hidden', 'true');

  // Header
  const header = document.createElement('div');
  header.className = 'glance-ai-header';
  const headerLeft = document.createElement('div');
  headerLeft.className = 'glance-ai-header-left';
  const titleEl = document.createElement('h2');
  titleEl.className = 'glance-ai-title';
  titleEl.textContent = 'Glance AI';
  const modelPill = document.createElement('nimi-model-pill');
  modelPill.setAttribute('slot-id', BRIEFING_SLOT_ID);
  headerLeft.append(titleEl, modelPill);

  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'glance-ai-close';
  closeBtn.dataset.testid = 'nimi-glance-ai-close';
  closeBtn.setAttribute('aria-label', 'Close drawer');
  closeBtn.textContent = '×';
  header.append(headerLeft, closeBtn);

  // Mode Tabs
  const tabs = document.createElement('div');
  tabs.className = 'glance-ai-tabs';
  tabs.setAttribute('role', 'tablist');

  const briefingTabBtn = document.createElement('button');
  briefingTabBtn.type = 'button';
  briefingTabBtn.className = 'glance-ai-tab is-active';
  briefingTabBtn.dataset.testid = 'nimi-mode-briefing';
  briefingTabBtn.setAttribute('role', 'tab');
  briefingTabBtn.setAttribute('aria-selected', 'true');
  briefingTabBtn.textContent = 'Daily Briefing';

  const yamlTabBtn = document.createElement('button');
  yamlTabBtn.type = 'button';
  yamlTabBtn.className = 'glance-ai-tab';
  yamlTabBtn.dataset.testid = 'nimi-mode-yaml';
  yamlTabBtn.setAttribute('role', 'tab');
  yamlTabBtn.setAttribute('aria-selected', 'false');
  yamlTabBtn.textContent = 'YAML Widget Builder';

  tabs.append(briefingTabBtn, yamlTabBtn);

  // Drawer body
  const body = document.createElement('div');
  body.className = 'glance-ai-body';

  const inputGroup = document.createElement('div');
  inputGroup.className = 'glance-ai-input-group';

  const promptTextarea = document.createElement('textarea');
  promptTextarea.className = 'glance-ai-textarea';
  promptTextarea.dataset.testid = 'nimi-briefing-prompt';
  promptTextarea.placeholder = 'Optional focus (e.g. top tech themes, market movers, open tasks)…';

  const chipsRow = document.createElement('div');
  chipsRow.className = 'glance-ai-chips is-hidden';
  for (const preset of YAML_QUICK_PROMPTS) {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'glance-ai-chip';
    chip.textContent = preset.label;
    chip.addEventListener('click', () => {
      promptTextarea.value = preset.prompt;
      promptTextarea.focus();
    });
    chipsRow.appendChild(chip);
  }

  const actionsRow = document.createElement('div');
  actionsRow.className = 'glance-ai-actions';

  const runBtn = document.createElement('button');
  runBtn.type = 'button';
  runBtn.className = 'glance-btn glance-btn-primary';
  runBtn.dataset.testid = 'nimi-briefing-run-btn';
  runBtn.textContent = 'Generate Briefing';

  const cancelBtn = document.createElement('button');
  cancelBtn.type = 'button';
  cancelBtn.className = 'glance-btn is-hidden';
  cancelBtn.dataset.testid = 'nimi-briefing-cancel-btn';
  cancelBtn.textContent = 'Cancel';

  const copyBtn = document.createElement('button');
  copyBtn.type = 'button';
  copyBtn.className = 'glance-btn glance-btn-ghost is-hidden';
  copyBtn.dataset.testid = 'nimi-briefing-copy-btn';
  copyBtn.textContent = 'Copy';

  actionsRow.append(runBtn, cancelBtn, copyBtn);
  inputGroup.append(promptTextarea, chipsRow, actionsRow);

  const outputBox = document.createElement('div');
  outputBox.className = 'glance-ai-output';
  outputBox.dataset.testid = 'nimi-briefing-output';
  outputBox.setAttribute('aria-live', 'polite');

  // YAML editor section (visible in YAML Widget Builder mode)
  const yamlSection = document.createElement('div');
  yamlSection.className = 'glance-yaml-section is-hidden';

  const yamlToolbar = document.createElement('div');
  yamlToolbar.className = 'glance-yaml-toolbar';
  const yamlLabel = document.createElement('span');
  yamlLabel.className = 'glance-yaml-label';
  yamlLabel.textContent = 'glance.yml';
  const reloadYamlBtn = document.createElement('button');
  reloadYamlBtn.type = 'button';
  reloadYamlBtn.className = 'glance-btn glance-btn-ghost';
  reloadYamlBtn.textContent = 'Reload from disk';
  yamlToolbar.append(yamlLabel, reloadYamlBtn);

  const yamlEditor = document.createElement('textarea');
  yamlEditor.className = 'glance-yaml-editor';
  yamlEditor.dataset.testid = 'nimi-yaml-editor';
  yamlEditor.spellcheck = false;
  yamlEditor.placeholder = 'Loading glance.yml…';

  const statusLine = document.createElement('div');
  statusLine.className = 'glance-status-line';
  statusLine.dataset.testid = 'nimi-yaml-status';

  const yamlFooter = document.createElement('div');
  yamlFooter.className = 'glance-yaml-footer';

  const yamlFooterLeft = document.createElement('div');
  yamlFooterLeft.className = 'glance-yaml-footer-left';

  const validateBtn = document.createElement('button');
  validateBtn.type = 'button';
  validateBtn.className = 'glance-btn';
  validateBtn.dataset.testid = 'nimi-yaml-validate-btn';
  validateBtn.textContent = 'Validate';

  const revealBtn = document.createElement('button');
  revealBtn.type = 'button';
  revealBtn.className = 'glance-btn glance-btn-ghost';
  revealBtn.dataset.testid = 'nimi-yaml-reveal-btn';
  revealBtn.textContent = 'Open folder';

  const resetBtn = document.createElement('button');
  resetBtn.type = 'button';
  resetBtn.className = 'glance-btn glance-btn-ghost';
  resetBtn.dataset.testid = 'nimi-yaml-reset-btn';
  resetBtn.textContent = 'Reset';

  yamlFooterLeft.append(validateBtn, revealBtn, resetBtn);

  const applyBtn = document.createElement('button');
  applyBtn.type = 'button';
  applyBtn.className = 'glance-btn glance-btn-primary';
  applyBtn.dataset.testid = 'nimi-yaml-apply-btn';
  applyBtn.textContent = 'Apply to glance.yml';

  yamlFooter.append(yamlFooterLeft, applyBtn);
  yamlSection.append(yamlToolbar, yamlEditor, statusLine, yamlFooter);

  body.append(inputGroup, outputBox, yamlSection);
  drawer.append(header, tabs, body);
  root.append(iframe, bootOverlay, triggerBtn, backdrop, drawer);
  mountPoint.appendChild(root);

  // State
  let drawerOpen = false;
  let activeMode: GlanceAiMode = 'briefing';
  let activeAbortController: AbortController | null = null;
  let briefingOutputText = '';
  let yamlOutputText = '';
  let briefingPromptDraft = '';
  let yamlPromptDraft = '';
  let configLoaded = false;
  let themeObserver: MutationObserver | null = null;
  let bootPollTimer: ReturnType<typeof setTimeout> | null = null;

  const setStatus = (message: string, tone: 'neutral' | 'error' | 'success' = 'neutral'): void => {
    statusLine.textContent = message;
    statusLine.className = `glance-status-line${tone === 'error' ? ' is-error' : tone === 'success' ? ' is-success' : ''}`;
  };

  const renderOutput = (): void => {
    const text = activeMode === 'briefing' ? briefingOutputText : yamlOutputText;
    const emptyHint = activeMode === 'briefing'
      ? 'Click Generate Briefing to summarize the headlines, weather, markets, and tasks visible on your dashboard.'
      : 'Describe widgets to add or edit (e.g. "Add an AI research RSS widget and Tokyo/SF world clocks"), or edit glance.yml directly below.';
    renderSafeMarkdownInto(outputBox, text, emptyHint);
    copyBtn.classList.toggle('is-hidden', activeMode !== 'briefing' || !briefingOutputText.trim());
  };

  const updateStreamingControls = (running: boolean): void => {
    runBtn.disabled = running;
    cancelBtn.classList.toggle('is-hidden', !running);
    runBtn.textContent = activeMode === 'briefing'
      ? (running ? 'Generating…' : 'Generate Briefing')
      : (running ? 'Generating…' : 'Generate YAML');
  };

  const loadConfigIntoEditor = async (force = false): Promise<string> => {
    if (configLoaded && !force && yamlEditor.value.trim()) {
      return yamlEditor.value;
    }
    try {
      const payload = await fetchGlanceConfig();
      if (payload.ok && typeof payload.yaml === 'string') {
        yamlEditor.value = payload.yaml;
        configLoaded = true;
        setStatus('');
        return payload.yaml;
      }
      setStatus(payload.error || 'Unable to load glance.yml.', 'error');
    } catch (error) {
      setStatus(error instanceof Error ? error.message : 'Unable to load glance.yml.', 'error');
    }
    return yamlEditor.value;
  };

  const switchMode = (nextMode: GlanceAiMode): void => {
    if (activeMode === 'briefing') {
      briefingPromptDraft = promptTextarea.value;
    } else {
      yamlPromptDraft = promptTextarea.value;
    }

    activeMode = nextMode;
    briefingTabBtn.classList.toggle('is-active', activeMode === 'briefing');
    briefingTabBtn.setAttribute('aria-selected', String(activeMode === 'briefing'));
    yamlTabBtn.classList.toggle('is-active', activeMode === 'yaml');
    yamlTabBtn.setAttribute('aria-selected', String(activeMode === 'yaml'));

    if (activeMode === 'briefing') {
      promptTextarea.value = briefingPromptDraft;
      promptTextarea.placeholder = 'Optional focus (e.g. top tech themes, market movers, open tasks)…';
      chipsRow.classList.add('is-hidden');
      outputBox.classList.remove('is-compact');
      yamlSection.classList.add('is-hidden');
    } else {
      promptTextarea.value = yamlPromptDraft;
      promptTextarea.placeholder = 'Describe widgets to add (e.g. "Add an AI research RSS widget and Tokyo/SF world clocks")…';
      chipsRow.classList.remove('is-hidden');
      outputBox.classList.add('is-compact');
      yamlSection.classList.remove('is-hidden');
      void loadConfigIntoEditor(false);
    }

    updateStreamingControls(activeAbortController !== null);
    renderOutput();
  };

  const openDrawer = (mode?: GlanceAiMode): void => {
    if (mode && mode !== activeMode) {
      switchMode(mode);
    } else if (activeMode === 'yaml' && !configLoaded) {
      void loadConfigIntoEditor(false);
    }
    drawerOpen = true;
    drawer.classList.add('is-open');
    drawer.setAttribute('aria-hidden', 'false');
    backdrop.classList.add('is-open');
    triggerBtn.setAttribute('aria-expanded', 'true');
  };

  const closeDrawer = (): void => {
    drawerOpen = false;
    drawer.classList.remove('is-open');
    drawer.setAttribute('aria-hidden', 'true');
    backdrop.classList.remove('is-open');
    triggerBtn.setAttribute('aria-expanded', 'false');
  };

  const syncThemeFromIframe = (): void => {
    try {
      const iframeDoc = iframe.contentDocument;
      if (!iframeDoc) return;
      applyThemeTokens(readThemeTokensFromDocument(iframeDoc));
      themeObserver?.disconnect();
      themeObserver = new MutationObserver(() => {
        try {
          if (iframe.contentDocument) {
            applyThemeTokens(readThemeTokensFromDocument(iframe.contentDocument));
          }
        } catch {
          // Ignore transient iframe unload.
        }
      });
      themeObserver.observe(iframeDoc.documentElement, {
        attributes: true,
        attributeFilter: ['data-theme', 'data-scheme', 'style'],
      });
    } catch {
      // Ignore while iframe is still booting.
    }
  };

  const handleIframeLoad = (): void => {
    try {
      const iframeDoc = iframe.contentDocument;
      const isGlancePage = Boolean(iframeDoc?.getElementById('page'));
      if (isGlancePage) {
        bootOverlay.classList.add('is-hidden');
        syncThemeFromIframe();
        return;
      }
    } catch {
      // Fall through to retry poll.
    }
    scheduleBootRetry();
  };

  let bootRetries = 0;
  const scheduleBootRetry = (): void => {
    if (options.skipIframeBoot || bootRetries >= 40) return;
    bootRetries += 1;
    if (bootPollTimer) clearTimeout(bootPollTimer);
    bootPollTimer = setTimeout(async () => {
      try {
        const res = await fetch('/__glance/api/healthz', { cache: 'no-store' });
        if (res.ok) {
          iframe.src = '/__glance/';
          return;
        }
      } catch {
        // Still booting.
      }
      scheduleBootRetry();
    }, 250);
  };

  iframe.addEventListener('load', handleIframeLoad);

  const runActiveMode = async (): Promise<void> => {
    if (activeAbortController) return;

    const mode = activeMode;
    const promptText = promptTextarea.value.trim();

    if (mode === 'yaml' && !promptText) {
      setStatus('Enter a widget description or edit glance.yml directly below.', 'neutral');
      promptTextarea.focus();
      return;
    }

    const controller = new AbortController();
    activeAbortController = controller;
    updateStreamingControls(true);
    setStatus('');

    if (mode === 'briefing') {
      briefingOutputText = '';
    } else {
      yamlOutputText = '';
    }
    renderOutput();

    try {
      const currentYaml = mode === 'yaml' ? await loadConfigIntoEditor(false) : '';
      if (controller.signal.aborted) {
        if (mode === 'yaml') {
          setStatus('Generation canceled. Existing glance.yml and layout were not changed.', 'neutral');
        }
        return;
      }

      let snapshot = readDashboardSnapshotFromDocument(null);
      try {
        snapshot = readDashboardSnapshotFromDocument(iframe.contentDocument);
      } catch {
        // Keep default empty snapshot if iframe is unavailable.
      }

      const result = await runGlanceAiStream({
        mode,
        promptText,
        dashboardSnapshot: snapshot,
        currentYaml,
        signal: controller.signal,
        requireRuntime: options.requireRuntime,
        onDelta: (accumulated) => {
          if (controller.signal.aborted) return;
          if (mode === 'briefing') {
            briefingOutputText = accumulated;
          } else {
            yamlOutputText = accumulated;
          }
          if (activeMode === mode) {
            renderOutput();
          }
        },
      });

      if (result.status === 'connection-required') {
        // Nimi Center drawer handles guidance; show zero redundant error toast.
        return;
      }

      if (result.status === 'canceled' || controller.signal.aborted) {
        if (mode === 'briefing' && result.status === 'canceled' && result.text) {
          briefingOutputText = result.text;
        } else if (mode === 'yaml') {
          if (result.status === 'canceled' && result.text) {
            yamlOutputText = result.text;
          }
          // CRITICAL: Never alter yamlEditor, glance.yml, or dashboard layout on cancel!
          setStatus('Generation canceled. Existing glance.yml and layout were not changed.', 'neutral');
        }
        renderOutput();
        return;
      }

      if (result.status === 'failed') {
        if (mode === 'briefing') {
          briefingOutputText = result.text
            ? `${result.text}\n\n(${result.message})`
            : result.message;
        } else {
          yamlOutputText = result.text || result.message;
          setStatus(result.message, 'error');
        }
        renderOutput();
        return;
      }

      if (mode === 'briefing') {
        briefingOutputText = result.text;
        renderOutput();
      } else {
        yamlOutputText = result.text;
        renderOutput();
        if (result.yamlCandidate && !controller.signal.aborted) {
          yamlEditor.value = result.yamlCandidate.yaml;
          try {
            const validation = await validateGlanceConfig(result.yamlCandidate.yaml);
            if (controller.signal.aborted) return;
            if (validation.valid) {
              setStatus(
                'YAML validated cleanly by Glance. Review below and click Apply to glance.yml.',
                'success',
              );
            } else {
              setStatus(validation.error || 'Generated YAML has validation errors — edit before applying.', 'error');
            }
          } catch {
            if (!controller.signal.aborted) {
              setStatus('YAML ready to review below. Click Apply to glance.yml to save.', 'neutral');
            }
          }
        } else if (!controller.signal.aborted) {
          setStatus('No YAML block was extracted from the reply. You can edit glance.yml directly below.', 'neutral');
        }
      }
    } finally {
      if (activeAbortController === controller) {
        activeAbortController = null;
      }
      updateStreamingControls(false);
    }
  };

  const cancelActiveStream = (): void => {
    activeAbortController?.abort();
  };

  triggerBtn.addEventListener('click', () => {
    if (drawerOpen) {
      closeDrawer();
    } else {
      openDrawer();
    }
  });
  closeBtn.addEventListener('click', closeDrawer);
  backdrop.addEventListener('click', closeDrawer);
  briefingTabBtn.addEventListener('click', () => switchMode('briefing'));
  yamlTabBtn.addEventListener('click', () => switchMode('yaml'));
  runBtn.addEventListener('click', () => void runActiveMode());
  cancelBtn.addEventListener('click', cancelActiveStream);

  copyBtn.addEventListener('click', async () => {
    if (!briefingOutputText.trim()) return;
    try {
      await navigator.clipboard.writeText(briefingOutputText);
      copyBtn.textContent = 'Copied';
      setTimeout(() => {
        copyBtn.textContent = 'Copy';
      }, 1400);
    } catch {
      // Clipboard may be unavailable in headless tests.
    }
  });

  reloadYamlBtn.addEventListener('click', () => {
    void loadConfigIntoEditor(true).then(() => {
      setStatus('Reloaded current glance.yml from disk.', 'neutral');
    });
  });

  validateBtn.addEventListener('click', async () => {
    const candidate = yamlEditor.value;
    if (!candidate.trim()) {
      setStatus('YAML cannot be empty.', 'error');
      return;
    }
    validateBtn.disabled = true;
    try {
      const res = await validateGlanceConfig(candidate);
      if (res.valid) {
        const pageCount = res.pages?.length ?? 0;
        setStatus(`Valid Glance config (${pageCount} page${pageCount === 1 ? '' : 's'}).`, 'success');
      } else {
        setStatus(res.error || 'Configuration is invalid.', 'error');
      }
    } catch (error) {
      setStatus(error instanceof Error ? error.message : 'Validation failed.', 'error');
    } finally {
      validateBtn.disabled = false;
    }
  });

  applyBtn.addEventListener('click', async () => {
    const candidate = yamlEditor.value;
    if (!candidate.trim()) {
      setStatus('YAML cannot be empty.', 'error');
      return;
    }
    applyBtn.disabled = true;
    try {
      const res = await saveGlanceConfig(candidate);
      if (!res.ok) {
        setStatus(res.error || 'Failed to apply glance.yml.', 'error');
        return;
      }
      setStatus('Saved to glance.yml and reloaded Glance.', 'success');
      if (!options.skipIframeBoot) {
        try {
          iframe.contentWindow?.location.reload();
        } catch {
          iframe.src = `/__glance/?reload=${Date.now()}`;
        }
      }
    } catch (error) {
      setStatus(error instanceof Error ? error.message : 'Failed to apply glance.yml.', 'error');
    } finally {
      applyBtn.disabled = false;
    }
  });

  resetBtn.addEventListener('click', async () => {
    resetBtn.disabled = true;
    try {
      const res = await resetGlanceConfig();
      if (res.ok && typeof res.yaml === 'string') {
        yamlEditor.value = res.yaml;
        setStatus('Restored starter glance.yml and reloaded Glance.', 'success');
        if (!options.skipIframeBoot) {
          iframe.src = '/__glance/';
        }
      } else {
        setStatus(res.error || 'Failed to reset glance.yml.', 'error');
      }
    } catch (error) {
      setStatus(error instanceof Error ? error.message : 'Failed to reset glance.yml.', 'error');
    } finally {
      resetBtn.disabled = false;
    }
  });

  revealBtn.addEventListener('click', () => {
    void revealGlanceConfigFile().catch(() => undefined);
  });

  const handleKeyDown = (event: KeyboardEvent): void => {
    if (event.key === 'Escape' && drawerOpen) {
      closeDrawer();
    } else if (event.altKey && !event.ctrlKey && !event.metaKey && event.code === 'KeyB') {
      event.preventDefault();
      if (drawerOpen) {
        closeDrawer();
      } else {
        openDrawer();
      }
    }
  };
  window.addEventListener('keydown', handleKeyDown);

  const clearAccountScopedAiOutputs = (): void => {
    cancelActiveStream();
    briefingOutputText = '';
    yamlOutputText = '';
    renderOutput();
  };

  // Passive scope lifecycle: NEVER wipe dashboard or drafts on transient scope: null.
  // Only cancel in-flight AI streams on disconnect, and clear transient AI output on explicit sign-out/revocation.
  const detachScopeLifecycle = attachGlanceScopeLifecycle(
    document.querySelector('nimi-shell'),
    {
      onTransientDisconnect: () => {
        // Keep Glance iframe, briefingOutputText, yamlEditor, and user state intact!
        cancelActiveStream();
      },
      onSignedOut: clearAccountScopedAiOutputs,
      onAccountRevoked: clearAccountScopedAiOutputs,
    },
  );

  renderOutput();

  return {
    openDrawer,
    closeDrawer,
    getMode: () => activeMode,
    getBriefingText: () => briefingOutputText,
    getYamlDraft: () => yamlEditor.value,
    destroy: () => {
      cancelActiveStream();
      detachScopeLifecycle();
      themeObserver?.disconnect();
      if (bootPollTimer) clearTimeout(bootPollTimer);
      window.removeEventListener('keydown', handleKeyDown);
      iframe.removeEventListener('load', handleIframeLoad);
    },
  };
}
