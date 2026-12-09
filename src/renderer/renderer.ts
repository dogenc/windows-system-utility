/**
 * SystemUtilitybyDGKN@Labs – Renderer (Shell)
 *
 * Laeuft ohne Node.js-Zugriff (contextIsolation + sandbox + strikte CSP).
 * Der einzige Weg nach draussen ist `window.dgkn` aus dem Preload-Skript.
 *
 * Das DOM wird bewusst per createElement/textContent aufgebaut statt per
 * innerHTML – so kann ein Pfadname niemals als Markup interpretiert werden.
 */

import { initMonitor, monitorViewChanged } from './monitor.js';
import { initPower, powerViewChanged } from './power.js';
import {
  byId,
  el,
  formatBytes,
  formatCount,
  pushSnapshot,
  setActiveView,
  setStatus,
  setText,
  type ViewName,
} from './ui.js';

const api = window.dgkn;

/* ------------------------------------------------------------------ *
 * Elemente
 * ------------------------------------------------------------------ */

const ui = {
  ageFilter: byId<HTMLSelectElement>('age-filter'),
  scan: byId<HTMLButtonElement>('btn-scan'),
  clean: byId<HTMLButtonElement>('btn-clean'),
  selectAll: byId<HTMLButtonElement>('btn-select-all'),

  totalSize: byId<HTMLDivElement>('total-size'),
  totalMeta: byId<HTMLSpanElement>('total-meta'),
  progress: byId<HTMLDivElement>('progress'),
  progressLabel: byId<HTMLSpanElement>('progress-label'),

  targetList: byId<HTMLUListElement>('target-list'),
  logBox: byId<HTMLDetailsElement>('log-box'),
  logCount: byId<HTMLSpanElement>('log-count'),
  logBody: byId<HTMLPreElement>('log-body'),

  pathFilter: byId<HTMLInputElement>('path-filter'),
  pathGrid: byId<HTMLDivElement>('path-grid'),

  refresh: byId<HTMLButtonElement>('btn-refresh'),
  infoBox: byId<HTMLDivElement>('info-box'),
  systemLine: byId<HTMLParagraphElement>('system-line'),
  elevation: byId<HTMLSpanElement>('elevation-badge'),
  versions: byId<HTMLSpanElement>('versions'),
};

/* ------------------------------------------------------------------ *
 * Zustand
 * ------------------------------------------------------------------ */

const state = {
  targets: [] as CleanTargetInfo[],
  scans: new Map<string, ScanResult>(),
  selected: new Set<string>(),
  locators: [] as LocatorPath[],
  busy: false,
};

/* ------------------------------------------------------------------ *
 * Busy / Auswahl
 * ------------------------------------------------------------------ */

function setBusy(busy: boolean, label = ''): void {
  state.busy = busy;
  ui.progress.hidden = !busy;
  ui.progressLabel.textContent = label;
  ui.refresh.disabled = busy;
  ui.scan.disabled = busy;
  byId<HTMLButtonElement>('dash-clean-scan').disabled = busy;
  updateSelectionState();
}

function selectableIds(): string[] {
  return state.targets.filter((target) => target.exists).map((target) => target.id);
}

function selectedExistingIds(): string[] {
  return state.targets
    .filter((target) => state.selected.has(target.id) && target.exists)
    .map((target) => target.id);
}

function updateSelectionState(): void {
  const selected = selectedExistingIds();
  ui.clean.disabled = state.busy || selected.length === 0;
  setText('cleaner-selection', `${formatCount(selected.length)} ausgewählt`);

  const all = selectableIds();
  ui.selectAll.textContent =
    all.length > 0 && selected.length === all.length ? 'Auswahl aufheben' : 'Alle auswählen';
}

/* ------------------------------------------------------------------ *
 * Cache & Temp-Cleaner
 * ------------------------------------------------------------------ */

function renderTargets(): void {
  ui.targetList.replaceChildren();

  if (state.targets.length === 0) {
    ui.targetList.appendChild(el('li', 'placeholder', 'Keine Ziele gefunden.'));
    return;
  }

  for (const target of state.targets) {
    const scan = state.scans.get(target.id);

    const checkbox = el('input');
    checkbox.type = 'checkbox';
    checkbox.setAttribute('aria-label', `${target.label} auswählen`);
    checkbox.checked = state.selected.has(target.id);
    checkbox.disabled = !target.exists;
    checkbox.addEventListener('change', () => {
      if (checkbox.checked) state.selected.add(target.id);
      else state.selected.delete(target.id);
      updateSelectionState();
    });

    const label = el('div', 'target__label');
    label.appendChild(el('span', undefined, target.label));

    const info = el('span', 'info-wrap');
    const infoButton = el('button', 'info-btn', 'i');
    infoButton.type = 'button';
    infoButton.setAttribute('aria-label', `Info zu ${target.label}`);
    infoButton.setAttribute('aria-expanded', 'false');
    infoButton.dataset['info'] = target.info;
    info.appendChild(infoButton);
    label.appendChild(info);

    if (target.requiresAdmin) label.appendChild(el('span', 'badge badge--warn', 'Admin'));
    if (!target.exists) label.appendChild(el('span', 'badge badge--missing', 'nicht vorhanden'));

    const main = el('div', 'target__main');
    main.appendChild(label);

    const pathLine = el('div', 'target__path', target.path);
    pathLine.title = target.path;
    main.appendChild(pathLine);

    const size = el('div', 'target__size');
    if (!target.exists) {
      size.classList.add('target__size--empty');
      size.textContent = '–';
    } else if (!scan) {
      size.classList.add('target__size--empty');
      size.textContent = 'nicht gescannt';
    } else if (scan.error) {
      size.classList.add('target__size--empty');
      size.textContent = 'Fehler';
      size.title = scan.error;
    } else {
      size.textContent = formatBytes(scan.bytes);
      size.appendChild(
        el(
          'small',
          undefined,
          `${formatCount(scan.files)} Dateien${scan.unreadable > 0 ? ` · ${formatCount(scan.unreadable)} gesperrt` : ''}`,
        ),
      );
    }

    const row = el('li', `target${target.exists ? '' : ' target--missing'}`);
    row.appendChild(checkbox);
    row.appendChild(main);
    row.appendChild(size);
    ui.targetList.appendChild(row);
  }
}

function renderTotals(): void {
  const scans = [...state.scans.values()];

  if (scans.length === 0) {
    ui.totalSize.textContent = '–';
    ui.totalMeta.textContent = 'Noch nicht gescannt';
    setText('dash-clean-size', '–');
    setText('dash-clean-meta', 'Noch nicht gescannt');
    return;
  }

  const bytes = scans.reduce((sum, scan) => sum + scan.bytes, 0);
  const files = scans.reduce((sum, scan) => sum + scan.files, 0);
  const locked = scans.reduce((sum, scan) => sum + scan.unreadable, 0);

  ui.totalSize.textContent = formatBytes(bytes);
  ui.totalMeta.textContent =
    `${formatCount(files)} Dateien in ${scans.length} Ordner(n)` +
    (locked > 0 ? ` · ${formatCount(locked)} Einträge nicht lesbar` : '');

  setText('dash-clean-size', formatBytes(bytes));
  setText('dash-clean-meta', `${formatCount(files)} Dateien bereit`);
}

async function loadTargets(): Promise<void> {
  state.targets = await api.cleaner.listTargets();

  // Vorauswahl: empfohlene Ziele, die es auf diesem System auch gibt.
  state.selected = new Set(
    state.targets.filter((target) => target.recommended && target.exists).map((target) => target.id),
  );

  renderTargets();
  updateSelectionState();
}

async function runScan(ids?: string[]): Promise<void> {
  const targetIds = ids ?? state.targets.filter((target) => target.exists).map((target) => target.id);

  if (targetIds.length === 0) {
    setStatus('Keine vorhandenen Ordner zum Scannen.', 'error');
    return;
  }

  setBusy(true, 'Scanne …');
  setStatus('Berechne Ordnergrößen …');

  try {
    const results = await api.cleaner.scan(targetIds);
    for (const result of results) state.scans.set(result.id, result);

    renderTargets();
    renderTotals();
    setStatus('Scan abgeschlossen.', 'ok');
  } catch (error) {
    setStatus(`Scan fehlgeschlagen: ${(error as Error).message}`, 'error');
  } finally {
    setBusy(false);
  }
}

function renderCleanLog(results: readonly CleanResult[]): void {
  const totalSkipped = results.reduce((sum, result) => sum + result.skippedTotal, 0);

  if (totalSkipped === 0) {
    ui.logBox.hidden = true;
    return;
  }

  const lines: string[] = [];
  for (const result of results) {
    if (result.skippedTotal === 0) continue;
    lines.push(`── ${result.path}  (${formatCount(result.skippedTotal)} übersprungen)`);
    for (const entry of result.skipped) {
      lines.push(`   [${entry.code}] ${entry.path}\n        ${entry.reason}`);
    }
    if (result.skippedTotal > result.skipped.length) {
      lines.push(`   … und ${formatCount(result.skippedTotal - result.skipped.length)} weitere`);
    }
    lines.push('');
  }

  ui.logCount.textContent = formatCount(totalSkipped);
  ui.logBody.textContent = lines.join('\n');
  ui.logBox.hidden = false;
}

async function runClean(): Promise<void> {
  const ids = selectedExistingIds();
  if (ids.length === 0) return;

  const bytes = ids.reduce((sum, id) => sum + (state.scans.get(id)?.bytes ?? 0), 0);
  const minAgeHours = Number(ui.ageFilter.value) || 0;

  // Bestaetigung holt sich der Main-Prozess ueber einen nativen Dialog.
  const confirmed = await api.cleaner.confirm({ count: ids.length, bytes, minAgeHours });
  if (!confirmed) {
    setStatus('Bereinigung abgebrochen.');
    return;
  }

  setBusy(true, 'Bereinige …');
  setStatus('Lösche temporäre Dateien …');

  try {
    const results = await api.cleaner.clean(ids, { minAgeHours });

    const freed = results.reduce((sum, result) => sum + result.freedBytes, 0);
    const files = results.reduce((sum, result) => sum + result.deletedFiles, 0);
    const folders = results.reduce((sum, result) => sum + result.deletedFolders, 0);
    const skipped = results.reduce((sum, result) => sum + result.skippedTotal, 0);
    const kept = results.reduce((sum, result) => sum + result.keptByAge, 0);

    renderCleanLog(results);

    setStatus(
      `${formatBytes(freed)} freigegeben · ${formatCount(files)} Dateien, ` +
        `${formatCount(folders)} Ordner gelöscht` +
        (skipped > 0 ? ` · ${formatCount(skipped)} übersprungen` : '') +
        (kept > 0 ? ` · ${formatCount(kept)} wegen Altersfilter behalten` : ''),
      'ok',
    );
  } catch (error) {
    setStatus(`Bereinigung fehlgeschlagen: ${(error as Error).message}`, 'error');
    setBusy(false);
    return;
  }

  setBusy(false);
  await runScan(ids); // Restgroesse direkt neu ermitteln
}

/* ------------------------------------------------------------------ *
 * Path-Locator
 * ------------------------------------------------------------------ */

function buildPathCard(entry: LocatorPath): HTMLElement {
  const head = el('div', 'path-card__head');
  head.appendChild(el('span', 'path-card__label', entry.label));

  const info = el('span', 'info-wrap');
  const infoButton = el('button', 'info-btn', 'i');
  infoButton.type = 'button';
  infoButton.setAttribute('aria-label', `Info zu ${entry.label}`);
  infoButton.setAttribute('aria-expanded', 'false');
  infoButton.dataset['info'] = entry.info;
  info.appendChild(infoButton);
  head.appendChild(info);

  if (!entry.exists) {
    head.appendChild(el('span', 'badge badge--missing', 'nicht vorhanden'));
  } else if (entry.sensitive) {
    head.appendChild(el('span', 'badge badge--warn', 'sensibel'));
  }

  const openButton = el('button', 'btn btn--mini', entry.kind === 'file' ? 'Ordner öffnen' : 'Öffnen');
  openButton.type = 'button';
  openButton.disabled = !entry.exists;
  openButton.addEventListener('click', () => void handleLocatorAction('open', entry, openButton));

  const revealButton = el('button', 'btn btn--mini', 'Im Explorer zeigen');
  revealButton.type = 'button';
  revealButton.disabled = !entry.exists;
  revealButton.addEventListener('click', () =>
    void handleLocatorAction('reveal', entry, revealButton),
  );

  const copyButton = el('button', 'btn btn--mini', 'Pfad kopieren');
  copyButton.type = 'button';
  copyButton.addEventListener('click', () => void handleLocatorAction('copy', entry, copyButton));

  const actions = el('div', 'path-card__actions');
  actions.appendChild(openButton);
  actions.appendChild(revealButton);
  actions.appendChild(copyButton);

  const classes = [
    'path-card',
    entry.sensitive ? 'path-card--sensitive' : '',
    entry.exists ? '' : 'path-card--missing',
  ]
    .filter(Boolean)
    .join(' ');

  const card = el('div', classes);
  card.appendChild(head);
  card.appendChild(el('div', 'path-card__path', entry.path));
  card.appendChild(actions);
  return card;
}

async function handleLocatorAction(
  action: 'open' | 'reveal' | 'copy',
  entry: LocatorPath,
  button: HTMLButtonElement,
): Promise<void> {
  button.disabled = true;
  try {
    const result = await api.locator[action](entry.id);
    if (result.ok) {
      const verb =
        action === 'copy'
          ? 'Pfad kopiert'
          : action === 'reveal'
            ? 'Im Explorer markiert'
            : 'Geöffnet';
      setStatus(`${verb}: ${entry.path}`, 'ok');
    } else {
      setStatus(`${entry.label}: ${result.error ?? 'Aktion fehlgeschlagen'}`, 'error');
    }
  } catch (error) {
    setStatus(`${entry.label}: ${(error as Error).message}`, 'error');
  } finally {
    // "Kopieren" bleibt immer nutzbar; Öffnen/Zeigen nur bei vorhandenem Pfad.
    if (action !== 'copy') button.disabled = !entry.exists;
    else button.disabled = false;
  }
}

function renderPaths(): void {
  const query = ui.pathFilter.value.trim().toLowerCase();
  const visible = query
    ? state.locators.filter(
        (entry) =>
          entry.label.toLowerCase().includes(query) || entry.path.toLowerCase().includes(query),
      )
    : state.locators;

  ui.pathGrid.replaceChildren();
  setText(
    'path-count',
    `${formatCount(visible.length)} von ${formatCount(state.locators.length)} Pfaden`,
  );

  if (visible.length === 0) {
    ui.pathGrid.appendChild(el('p', 'placeholder', 'Kein Pfad passt zum Filter.'));
    return;
  }

  for (const entry of visible) ui.pathGrid.appendChild(buildPathCard(entry));
}

async function loadPaths(): Promise<void> {
  state.locators = await api.locator.list();
  renderPaths();
}

/* ------------------------------------------------------------------ *
 * Systeminfo
 * ------------------------------------------------------------------ */

async function loadSystemInfo(): Promise<void> {
  const info = await api.system.info();

  // Laufwerke stehen in Uebersicht und Monitor – die Kopfzeile bleibt kurz.
  ui.systemLine.textContent =
    `${info.username}@${info.hostname}  ·  ${info.platform} ${info.release}`;
  ui.systemLine.title = `${info.platform} ${info.release} (${info.arch})`;
  ui.systemLine.title = info.drives
    .filter((drive) => drive.totalBytes > 0)
    .map((drive) => `${drive.name}: ${formatBytes(drive.freeBytes)} frei`)
    .join('  ·  ');

  ui.elevation.textContent = info.isElevated
    ? 'Rechte: Administrator'
    : 'Rechte: Standardbenutzer';
  ui.elevation.className = `badge ${info.isElevated ? 'badge--ok' : 'badge--muted'}`;
  ui.elevation.title = info.isElevated
    ? 'System-Ordner wie C:\\Windows\\Temp können vollständig bereinigt werden.'
    : 'Ohne Administratorrechte werden geschützte Dateien übersprungen.';

  ui.versions.textContent =
    `Electron ${info.versions.electron} · Node ${info.versions.node} · Chromium ${info.versions.chrome}`;
}

/* ------------------------------------------------------------------ *
 * Info-Boxen (Hover + Klick)
 * ------------------------------------------------------------------ */

let pinnedInfo: HTMLElement | null = null;

function showInfo(button: HTMLElement): void {
  const text = button.dataset['info'];
  if (!text) return;

  ui.infoBox.textContent = text;
  ui.infoBox.hidden = false;

  const anchor = button.getBoundingClientRect();
  const box = ui.infoBox.getBoundingClientRect();
  const margin = 8;

  let left = anchor.left + anchor.width / 2 - box.width / 2;
  left = Math.max(margin, Math.min(left, window.innerWidth - box.width - margin));

  const below = anchor.bottom + margin;
  const top =
    below + box.height > window.innerHeight - margin
      ? anchor.top - box.height - margin
      : below;

  ui.infoBox.style.left = `${Math.round(left)}px`;
  ui.infoBox.style.top = `${Math.round(Math.max(margin, top))}px`;
}

function hideInfo(): void {
  ui.infoBox.hidden = true;
  if (pinnedInfo) {
    pinnedInfo.setAttribute('aria-expanded', 'false');
    pinnedInfo = null;
  }
}

function asInfoButton(target: EventTarget | null): HTMLElement | null {
  return target instanceof Element ? target.closest<HTMLElement>('.info-btn') : null;
}

function wireInfoBoxes(): void {
  document.addEventListener('mouseover', (event) => {
    if (pinnedInfo) return;
    const button = asInfoButton(event.target);
    if (button) showInfo(button);
    else if (!ui.infoBox.hidden) hideInfo();
  });

  document.addEventListener('focusin', (event) => {
    const button = asInfoButton(event.target);
    if (button) showInfo(button);
  });

  document.addEventListener('click', (event) => {
    const button = asInfoButton(event.target);

    if (!button) {
      hideInfo();
      return;
    }

    if (pinnedInfo === button) {
      hideInfo();
      return;
    }

    if (pinnedInfo) pinnedInfo.setAttribute('aria-expanded', 'false');
    pinnedInfo = button;
    button.setAttribute('aria-expanded', 'true');
    showInfo(button);
  });

  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') hideInfo();
  });

  window.addEventListener('resize', hideInfo);
  document.querySelector('.layout')?.addEventListener('scroll', hideInfo, { passive: true });
}

/* ------------------------------------------------------------------ *
 * Navigation
 * ------------------------------------------------------------------ */

const VIEWS: readonly ViewName[] = ['dashboard', 'monitor', 'energy', 'cleaner', 'paths'];

const railButtons = Array.from(
  document.querySelectorAll<HTMLButtonElement>('.rail__item[data-view]'),
);

function setView(view: ViewName): void {
  setActiveView(view);

  for (const button of railButtons) {
    const isActive = button.dataset['view'] === view;
    button.classList.toggle('is-active', isActive);
    if (isActive) button.setAttribute('aria-current', 'page');
    else button.removeAttribute('aria-current');
  }

  for (const panel of document.querySelectorAll<HTMLElement>('[data-view-panel]')) {
    panel.classList.toggle('is-active', panel.dataset['viewPanel'] === view);
  }

  document.querySelector('.layout')?.scrollTo({ top: 0 });
  monitorViewChanged(view);
  powerViewChanged(view);
}

function asView(value: string | undefined): ViewName | null {
  return value && (VIEWS as readonly string[]).includes(value) ? (value as ViewName) : null;
}

function wireNavigation(): void {
  for (const button of railButtons) {
    button.addEventListener('click', () => {
      const view = asView(button.dataset['view']);
      if (view) setView(view);
    });
  }

  for (const link of document.querySelectorAll<HTMLButtonElement>('[data-goto]')) {
    link.addEventListener('click', () => {
      const view = asView(link.dataset['goto']);
      if (view) setView(view);
    });
  }
}

/* ------------------------------------------------------------------ *
 * Start
 * ------------------------------------------------------------------ */

function wireEvents(): void {
  ui.scan.addEventListener('click', () => void runScan());
  ui.clean.addEventListener('click', () => void runClean());
  ui.pathFilter.addEventListener('input', renderPaths);

  ui.selectAll.addEventListener('click', () => {
    const all = selectableIds();
    if (all.length === 0) return;

    const noneSelected = all.some((id) => !state.selected.has(id));
    state.selected = noneSelected ? new Set(all) : new Set<string>();

    renderTargets();
    updateSelectionState();
  });

  ui.clean.addEventListener('dblclick', (event) => event.preventDefault());

  byId('dash-clean-scan').addEventListener('click', () => void runScan());
  byId('dash-clean-open').addEventListener('click', () => setView('cleaner'));

  ui.refresh.addEventListener('click', () => {
    state.scans.clear();
    void bootstrap();
  });

  api.onProgress((event) => {
    const prefix = event.phase === 'scan' ? 'Scanne' : 'Lösche';
    ui.progressLabel.textContent =
      `${prefix}  ${formatCount(event.files)} Dateien · ${formatBytes(event.bytes)}  —  ${event.currentPath}`;
  });

  wireInfoBoxes();
  wireNavigation();
}

async function bootstrap(): Promise<void> {
  setBusy(true, 'Lade …');
  try {
    await Promise.all([loadSystemInfo(), loadTargets(), loadPaths()]);
    renderTotals();
    updateSelectionState();
    setStatus('Bereit. Live-Telemetrie ist aktiv.');
  } catch (error) {
    setStatus(`Initialisierung fehlgeschlagen: ${(error as Error).message}`, 'error');
  } finally {
    setBusy(false);
  }
}

initMonitor();
initPower();
wireEvents();

// Live-Messung starten und Werte an alle Ansichten verteilen.
api.monitor.subscribe((snapshot) => {
  pushSnapshot(snapshot);
});

setView('dashboard');
void bootstrap();
