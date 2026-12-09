/**
 * NEXUS Monitor – alles, was das System gerade tut.
 *
 * Diese Datei rendert die Kennzahlen in der Uebersicht, die Live-Karten im
 * Monitor und die Tabellen fuer Programme und Dienste. Sie laeuft vollstaendig
 * ohne Node.js und bezieht alle Daten aus `window.dgkn`.
 */

import {
  byId,
  clamp,
  createSpark,
  el,
  formatBytes,
  formatCount,
  formatPercent,
  formatRate,
  getActiveView,
  getHistory,
  getSnapshot,
  onSnapshot,
  setBar,
  setStatus,
  setText,
  updateRing,
  type Spark,
  type ViewName,
} from './ui.js';

const api = window.dgkn;

/* ------------------------------------------------------------------ *
 * Zustand
 * ------------------------------------------------------------------ */

type ProcessSort = 'cpu' | 'memory' | 'name' | 'pid';
type ServiceFilter = 'all' | 'running' | 'stopped';

const state = {
  processes: [] as MonitorProcess[],
  processTotal: 0,
  processError: '',
  processLoading: false,
  processLoadedAt: 0,
  services: [] as MonitorService[],
  serviceTotal: 0,
  serviceError: '',
  serviceLoading: false,
  serviceLoaded: false,
  processQuery: '',
  processSort: 'cpu' as ProcessSort,
  serviceQuery: '',
  serviceFilter: 'all' as ServiceFilter,
  activeTab: 'live',
  pollTimer: 0,
  view: 'dashboard' as ViewName,
};

const sparks: Record<string, Spark> = {};
let coreBars: HTMLElement[] = [];

/** Nur fuer die Anzeige: der Main-Prozess prueft erneut und entscheidet. */
const PROTECTED_PROCESSES = new Set([
  'system',
  'idle',
  'registry',
  'smss.exe',
  'csrss.exe',
  'wininit.exe',
  'winlogon.exe',
  'services.exe',
  'lsass.exe',
  'svchost.exe',
  'fontdrvhost.exe',
  'dwm.exe',
  'sihost.exe',
  'ctfmon.exe',
]);

const SERVICE_STATE: Record<string, string> = {
  Running: 'Läuft',
  Stopped: 'Gestoppt',
  StartPending: 'Startet …',
  StopPending: 'Stoppt …',
  Paused: 'Angehalten',
  PausePending: 'Pausiert …',
  ContinuePending: 'Läuft weiter …',
  Unknown: 'Unbekannt',
};

const GPU_SOURCE: Record<MonitorGpu['source'], string> = {
  perf: 'Performance-Counter',
  'nvidia-smi': 'nvidia-smi',
  'amd-smi': 'amd-smi',
  'rocm-smi': 'rocm-smi',
  'xpu-smi': 'xpu-smi',
  'get-counter': 'Windows-Counter',
  mixed: 'Counter + Hersteller-Tool',
  none: 'keine Quelle',
};

const SERVICE_START: Record<string, string> = {
  Automatic: 'Automatisch',
  'Automatic (Delayed Start)': 'Automatisch (verzögert)',
  'Automatic (Delayed)': 'Automatisch (verzögert)',
  Manual: 'Manuell',
  Disabled: 'Deaktiviert',
  Boot: 'Beim Start',
  System: 'Systemstart',
};

/* ------------------------------------------------------------------ *
 * Aufbau
 * ------------------------------------------------------------------ */

export function initMonitor(): void {
  sparks['dash-cpu'] = mountSpark('dash-cpu-spark', 'mint');
  sparks['dash-gpu'] = mountSpark('dash-gpu-spark', 'iris');
  sparks['dash-ram'] = mountSpark('dash-ram-spark', 'ice');
  sparks['dash-disk'] = mountSpark('dash-disk-spark', 'amber');
  sparks['dash-net'] = mountSpark('dash-net-spark', 'rose');
  sparks['mon-cpu'] = mountSpark('mon-cpu-spark', 'mint');
  sparks['mon-gpu'] = mountSpark('mon-gpu-spark', 'iris');
  sparks['mon-ram'] = mountSpark('mon-ram-spark', 'ice');
  sparks['mon-disk'] = mountSpark('mon-disk-spark', 'amber');
  sparks['mon-net'] = mountSpark('mon-net-spark', 'rose');

  wireTabs();
  wireProcesses();
  wireServices();
  wireTools();

  onSnapshot((snapshot) => {
    renderChips(snapshot);
    if (state.view === 'dashboard') renderDashboard(snapshot);
    if (state.view === 'monitor') renderMonitor(snapshot);
  });

  // Der erste Stand kann eintreffen, bevor die Ansicht sichtbar ist.
  const initial = getSnapshot();
  if (initial) renderDashboard(initial);
}

function mountSpark(mountId: string, tone: Parameters<typeof createSpark>[0]): Spark {
  const spark = createSpark(tone);
  byId(mountId).replaceChildren(spark.svg);
  return spark;
}

export function monitorViewChanged(view: ViewName): void {
  state.view = view;

  if (view === 'dashboard' || view === 'monitor') {
    const snapshot = getSnapshot();
    if (snapshot) {
      renderChips(snapshot);
      if (view === 'dashboard') renderDashboard(snapshot);
      else renderMonitor(snapshot);
    }
    ensurePolling(true);
  } else {
    ensurePolling(false);
  }
}

/* ------------------------------------------------------------------ *
 * Kopfzeile
 * ------------------------------------------------------------------ */

function renderChips(snapshot: MonitorSnapshot): void {
  setText('stat-cpu', formatPercent(snapshot.cpu.usagePercent));
  setText('stat-ram', formatPercent(snapshot.memory.usagePercent));

  const gpu = snapshot.gpus[0];
  setText('stat-gpu', gpu && gpu.usagePercent !== null ? formatPercent(gpu.usagePercent) : '–');
  setText('stat-power', `${Math.round(snapshot.power.watts)} W`);
  setText(
    'stat-net',
    formatRate(snapshot.network.receivedBytesPerSec + snapshot.network.sentBytesPerSec),
  );

  setText(
    'dash-mode',
    snapshot.sensorMode === 'windows' ? 'Sensoren aktiv' : 'Reduzierte Messung',
  );

  const live = byId('live-pill');
  live.classList.toggle('is-off', snapshot.sensorMode !== 'windows');
  live.title =
    snapshot.sensorMode === 'windows'
      ? 'Live-Sensoren aktiv'
      : snapshot.notes[0] ?? 'Reduzierte Messung';
}

/* ------------------------------------------------------------------ *
 * Übersicht
 * ------------------------------------------------------------------ */

function renderDashboard(snapshot: MonitorSnapshot): void {
  const history = getHistory();
  const cpuSeries = history.map((sample) => sample.cpu.usagePercent);
  const gpuSeries = history.map((sample) => sample.gpus[0]?.usagePercent ?? null);
  const ramSeries = history.map((sample) => sample.memory.usagePercent);
  const diskSeries = history.map((sample) => sample.diskIo.activePercent);
  const netSeries = history.map(
    (sample) => sample.network.receivedBytesPerSec + sample.network.sentBytesPerSec,
  );

  const gpu = snapshot.gpus[0];
  const gpuUsage = gpu?.usagePercent ?? null;

  updateRing(byId('dash-cpu-ring'), snapshot.cpu.usagePercent);
  updateRing(byId('dash-gpu-ring'), gpuUsage ?? 0, gpuUsage === null ? '–' : undefined);
  updateRing(byId('dash-ram-ring'), snapshot.memory.usagePercent);

  const systemDisk =
    snapshot.disks.find((disk) => disk.name.toUpperCase().startsWith('C:')) ?? snapshot.disks[0];
  updateRing(byId('dash-disk-ring'), systemDisk?.usagePercent ?? 0, systemDisk ? undefined : '–');

  setText('dash-cpu-tag', `${snapshot.cpu.cores}C / ${snapshot.cpu.logical}T`);
  setText(
    'dash-cpu-sub',
    `${snapshot.cpu.model.replace(/\(R\)|\(TM\)|CPU|Processor/gi, '').replace(/\s+/g, ' ').trim() || 'CPU'}`,
  );
  setText(
    'dash-gpu-tag',
    gpu?.temperatureC !== null && gpu?.temperatureC !== undefined
      ? `${Math.round(gpu.temperatureC)} °C`
      : '–',
  );
  setText(
    'dash-gpu-sub',
    gpu
      ? gpu.temperatureC === null
        ? `${gpu.name} · Temperatur nicht verfügbar`
        : gpu.name
      : 'GPU-Daten nicht verfügbar',
  );
  setText(
    'dash-ram-tag',
    `${formatBytes(snapshot.memory.usedBytes)} / ${formatBytes(snapshot.memory.totalBytes)}`,
  );
  setText('dash-ram-sub', `${formatBytes(snapshot.memory.freeBytes)} frei`);
  setText('dash-disk-tag', systemDisk ? `${formatBytes(systemDisk.freeBytes)} frei` : '–');
  setText(
    'dash-disk-sub',
    systemDisk ? `${systemDisk.name} ${systemDisk.label}`.trim() : 'Keine Laufwerksdaten',
  );

  sparks['dash-cpu']?.update(cpuSeries, 100);
  sparks['dash-gpu']?.update(gpuSeries, 100);
  sparks['dash-ram']?.update(ramSeries, 100);
  sparks['dash-disk']?.update(diskSeries, 100);
  sparks['dash-net']?.update(netSeries);

  /* Leistung */
  const power = snapshot.power;
  setText('dash-power', power.watts.toLocaleString('de-DE', { maximumFractionDigits: 1 }));
  setText('dash-power-source', power.source);
  setText(
    'dash-power-note',
    power.estimated ? 'Schätzung aus Auslastung' : 'Hardware-Sensor',
  );
  setText(
    'dash-power-session',
    `Sitzung: ${snapshot.energy.sessionWh.toFixed(1)} Wh · Ø ${Math.round(snapshot.energy.averageWatts)} W`,
  );

  const totalPart = Math.max(1, power.cpuWatts + power.gpuWatts + power.otherWatts);
  setBar('dash-bar-cpu', (power.cpuWatts / totalPart) * 100);
  setBar('dash-bar-gpu', (power.gpuWatts / totalPart) * 100);
  setBar('dash-bar-other', (power.otherWatts / totalPart) * 100);
  setText('dash-bar-cpu-val', `${power.cpuWatts.toFixed(0)} W`);
  setText('dash-bar-gpu-val', `${power.gpuWatts.toFixed(0)} W`);
  setText('dash-bar-other-val', `${power.otherWatts.toFixed(0)} W`);

  /* Netzwerk */
  setText('dash-net-down', formatRate(snapshot.network.receivedBytesPerSec));
  setText('dash-net-up', formatRate(snapshot.network.sentBytesPerSec));
  setText(
    'dash-net-link',
    snapshot.network.linkSpeedBytesPerSec > 0
      ? `${formatBytes(snapshot.network.linkSpeedBytesPerSec)}/s Link`
      : `${snapshot.network.activeInterfaces} Adapter`,
  );
  setText(
    'dash-net-total',
    `Sitzung: ${formatBytes(snapshot.energy.receivedTotalBytes)} ↓ · ${formatBytes(snapshot.energy.sentTotalBytes)} ↑`,
  );
}

/* ------------------------------------------------------------------ *
 * Monitor – Live
 * ------------------------------------------------------------------ */

function renderMonitor(snapshot: MonitorSnapshot): void {
  const history = getHistory();
  const gpu = snapshot.gpus[0];

  /* CPU */
  setText('mon-cpu-model', compactModel(snapshot.cpu.model));
  setText(
    'mon-cpu-tag',
    `${snapshot.cpu.cores} Kerne · ${snapshot.cpu.logical} Threads · ${Math.round(snapshot.cpu.maxClockMhz)} MHz`,
  );
  updateRing(byId('mon-cpu-ring'), snapshot.cpu.usagePercent);
  renderCores(snapshot.cpu.perCore);
  sparks['mon-cpu']?.update(
    history.map((sample) => sample.cpu.usagePercent),
    100,
  );

  /* GPU */
  setText('mon-gpu-name', gpu ? gpuLabel(gpu) : 'Keine GPU-Daten verfügbar');
  setText(
    'mon-gpu-temp',
    gpu?.temperatureC !== null && gpu?.temperatureC !== undefined
      ? `${Math.round(gpu.temperatureC)} °C`
      : 'Temp. nicht verfügbar',
  );
  updateRing(
    byId('mon-gpu-ring'),
    gpu?.usagePercent ?? 0,
    gpu?.usagePercent === null || gpu?.usagePercent === undefined ? '–' : undefined,
  );
  setText(
    'mon-gpu-vram',
    gpu?.memoryUsedBytes !== null && gpu?.memoryUsedBytes !== undefined
      ? formatBytes(gpu.memoryUsedBytes)
      : 'nicht verfügbar',
  );
  setText(
    'mon-gpu-vram-total',
    gpu?.memoryTotalBytes !== null && gpu?.memoryTotalBytes !== undefined
      ? formatBytes(gpu.memoryTotalBytes)
      : 'nicht verfügbar',
  );
  sparks['mon-gpu']?.update(
    history.map((sample) => sample.gpus[0]?.usagePercent ?? null),
    100,
  );

  /* RAM */
  updateRing(byId('mon-ram-ring'), snapshot.memory.usagePercent);
  setText(
    'mon-ram-detail',
    `${formatBytes(snapshot.memory.usedBytes)} von ${formatBytes(snapshot.memory.totalBytes)}`,
  );
  setText('mon-ram-used', formatBytes(snapshot.memory.usedBytes));
  setText(
    'mon-ram-swap',
    snapshot.memory.swapTotalBytes > 0
      ? `${formatBytes(snapshot.memory.swapUsedBytes)} / ${formatBytes(snapshot.memory.swapTotalBytes)}`
      : '–',
  );
  sparks['mon-ram']?.update(
    history.map((sample) => sample.memory.usagePercent),
    100,
  );

  /* Datenträger */
  const systemDisk =
    snapshot.disks.find((disk) => disk.name.toUpperCase().startsWith('C:')) ?? snapshot.disks[0];
  setText(
    'mon-disk-hint',
    systemDisk
      ? `${systemDisk.name} ${formatBytes(systemDisk.freeBytes)} frei von ${formatBytes(systemDisk.totalBytes)}`
      : 'Keine Laufwerksdaten',
  );
  setText('mon-disk-read', formatRate(snapshot.diskIo.readBytesPerSec));
  setText('mon-disk-write', formatRate(snapshot.diskIo.writeBytesPerSec));
  setText('mon-disk-active', formatPercent(snapshot.diskIo.activePercent));
  sparks['mon-disk']?.update(
    history.map((sample) => sample.diskIo.activePercent),
    100,
  );

  /* Netzwerk */
  setText('mon-net-in', formatRate(snapshot.network.receivedBytesPerSec));
  setText('mon-net-out', formatRate(snapshot.network.sentBytesPerSec));
  setText(
    'mon-net-link',
    snapshot.network.linkSpeedBytesPerSec > 0
      ? `Link ${formatBytes(snapshot.network.linkSpeedBytesPerSec)}/s`
      : `${snapshot.network.activeInterfaces} Adapter`,
  );
  sparks['mon-net']?.update(
    history.map((sample) => sample.network.receivedBytesPerSec + sample.network.sentBytesPerSec),
  );

  /* Temperaturen */
  renderTempStrip(snapshot);
  renderSensors(snapshot);
}

function gpuLabel(gpu: MonitorGpu): string {
  if (gpu.source === 'perf' || gpu.source === 'none') return gpu.name;

  return `${gpu.name} · ${GPU_SOURCE[gpu.source]}`;
}

function compactModel(model: string): string {
  return model
    .replace(/\(R\)|\(TM\)|\(tm\)/g, '')
    .replace(/\bCPU\b|\bProcessor\b/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function renderCores(perCore: number[]): void {
  const host = byId('mon-cores');

  if (coreBars.length !== perCore.length) {
    host.replaceChildren();
    coreBars = perCore.map(() => {
      const track = el('div', 'core');
      const fill = el('i');
      track.appendChild(fill);
      host.appendChild(track);
      return fill;
    });
  }

  perCore.forEach((value, index) => {
    const fill = coreBars[index];
    if (!fill) return;
    fill.style.height = `${Math.max(3, clamp(value))}%`;
    fill.parentElement?.classList.toggle('is-hot', value >= 85);
  });
}

function tempClass(celsius: number): string {
  if (celsius >= 80) return 'is-hot';
  if (celsius >= 65) return 'is-warm';
  return '';
}

function renderTempStrip(snapshot: MonitorSnapshot): void {
  const host = byId('mon-temps');
  setText(
    'mon-temp-hint',
    snapshot.temperatures.length > 0
      ? `${snapshot.temperatures.length} Sensoren`
      : 'nicht verfügbar',
  );

  if (snapshot.temperatures.length === 0) {
    host.replaceChildren(el('p', 'placeholder', 'Temperatur nicht verfügbar.'));
    return;
  }

  host.replaceChildren(
    ...snapshot.temperatures.map((sensor) => {
      const chip = el('div', `temp-chip ${tempClass(sensor.celsius)}`);
      chip.appendChild(el('strong', undefined, `${sensor.celsius.toFixed(1)} °C`));
      chip.appendChild(el('span', undefined, sensor.label));
      chip.title = `${sensor.label} · ${sensor.source}`;
      return chip;
    }),
  );
}

function renderSensors(snapshot: MonitorSnapshot): void {
  /* Thermische Sensoren */
  const tempHost = byId('sensor-temps');
  if (snapshot.temperatures.length === 0) {
    tempHost.replaceChildren(el('p', 'placeholder', 'Temperatur nicht verfügbar.'));
  } else {
    tempHost.replaceChildren(
      ...snapshot.temperatures.map((sensor) => {
        const card = el('div', 'sensor-card');
        const value = el('div', `sensor-card__value ${tempClass(sensor.celsius)}`);
        value.textContent = sensor.celsius.toFixed(1);
        value.appendChild(el('span', undefined, '°C'));
        card.appendChild(value);
        card.appendChild(el('span', 'sensor-card__label', `${sensor.label} · ${sensor.source}`));
        return card;
      }),
    );
  }

  const onlyAcpi =
    snapshot.temperatures.length > 0 &&
    snapshot.temperatures.every((sensor) => sensor.source === 'ACPI');
  setText(
    'sensor-temp-note',
    snapshot.temperatures.length === 0
      ? 'Kein Temperatursensor gefunden. OpenHardwareMonitor liefert genauere Werte.'
      : onlyAcpi
        ? 'Nur ACPI-Zonen verfügbar – je nach Mainboard sind die Werte grob.'
        : '',
  );

  /* Grafikkarten */
  const gpuHost = byId('sensor-gpu');
  if (snapshot.gpus.length === 0) {
    gpuHost.replaceChildren(el('p', 'placeholder', 'Keine Grafikkarte gemeldet.'));
  } else {
    gpuHost.replaceChildren(
      ...snapshot.gpus.map((gpu) => {
        const row = el('div', 'sensor-row');
        const left = el('div');

        const name = el('div', 'sensor-row__name', gpu.name);
        const meta = el(
          'div',
          'sensor-row__meta',
          [
            gpu.usagePercent === null
              ? 'Auslastung nicht verfügbar'
              : `Auslastung ${formatPercent(gpu.usagePercent)}`,
            gpu.memoryTotalBytes !== null
              ? `VRAM ${formatBytes(gpu.memoryTotalBytes)}`
              : 'VRAM nicht verfügbar',
            gpu.temperatureC !== null
              ? `${gpu.temperatureC.toFixed(1)} °C`
              : 'Temperatur nicht verfügbar',
            gpu.source === 'none' ? null : `Quelle ${GPU_SOURCE[gpu.source]}`,
          ]
            .filter((part): part is string => part !== null)
            .join(' · '),
        );

        left.appendChild(name);
        left.appendChild(meta);

        const right = el('div', 'sensor-row__value');

        if (gpu.usagePercent === null) {
          right.appendChild(el('span', undefined, '–'));
        } else {
          const bar = el('div', 'bar');
          bar.style.width = '72px';
          const fill = el('i');
          fill.style.width = `${clamp(gpu.usagePercent)}%`;
          fill.style.background = 'linear-gradient(90deg, var(--iris), var(--ice))';
          bar.appendChild(fill);
          right.appendChild(bar);
          right.appendChild(el('span', undefined, formatPercent(gpu.usagePercent)));
        }

        row.appendChild(left);
        row.appendChild(right);
        return row;
      }),
    );
  }

  /* Datenträger */
  const diskBody = byId<HTMLTableSectionElement>('sensor-disks');
  if (snapshot.disks.length === 0) {
    const row = el('tr');
    const cell = el('td', 'placeholder', 'Keine Laufwerksdaten gemeldet.');
    cell.colSpan = 6;
    row.appendChild(cell);
    diskBody.replaceChildren(row);
  } else {
    diskBody.replaceChildren(
      ...snapshot.disks.map((disk) => {
        const row = el('tr');
        row.appendChild(el('td', undefined, disk.name));
        row.appendChild(el('td', 'mono', disk.label || '–'));

        const used = el('td', 'num', formatBytes(disk.usedBytes));
        const free = el('td', 'num', formatBytes(disk.freeBytes));
        const total = el('td', 'num', formatBytes(disk.totalBytes));

        const barCell = el('td', 'num bar-cell');
        const wrapper = el('div', 'disk-bar');
        const bar = el('div', 'bar');
        const fill = el('i');
        fill.style.width = `${clamp(disk.usagePercent)}%`;
        fill.style.background = 'linear-gradient(90deg, var(--mint), var(--ice))';
        bar.appendChild(fill);
        wrapper.appendChild(bar);
        wrapper.appendChild(el('b', undefined, formatPercent(disk.usagePercent)));
        barCell.appendChild(wrapper);

        row.appendChild(used);
        row.appendChild(free);
        row.appendChild(total);
        row.appendChild(barCell);
        return row;
      }),
    );
  }

  setText(
    'sensor-note',
    snapshot.sensorMode === 'windows' ? '' : snapshot.notes[0] ?? 'Reduzierte Messung aktiv.',
  );
}

/* ------------------------------------------------------------------ *
 * Tabs
 * ------------------------------------------------------------------ */

function wireTabs(): void {
  const tabs = document.querySelectorAll<HTMLButtonElement>('.tab[data-mon-tab]');
  for (const tab of tabs) {
    tab.addEventListener('click', () => {
      const name = tab.dataset['monTab'] ?? 'live';
      state.activeTab = name;

      for (const other of tabs) {
        const isActive = other === tab;
        other.classList.toggle('is-active', isActive);
        other.setAttribute('aria-selected', String(isActive));
      }

      for (const pane of document.querySelectorAll<HTMLElement>('.tabpane[data-mon-pane]')) {
        pane.classList.toggle('is-active', pane.dataset['monPane'] === name);
      }

      if (name === 'processes') void refreshProcesses();
      if (name === 'services') void refreshServices();
    });
  }
}

/* ------------------------------------------------------------------ *
 * Prozesse
 * ------------------------------------------------------------------ */

function wireProcesses(): void {
  byId<HTMLInputElement>('proc-search').addEventListener('input', (event) => {
    state.processQuery = (event.target as HTMLInputElement).value.trim().toLowerCase();
    renderProcessTable();
  });

  byId<HTMLSelectElement>('proc-sort').addEventListener('change', (event) => {
    state.processSort = (event.target as HTMLSelectElement).value as ProcessSort;
    renderProcessTable();
  });

  byId('proc-refresh').addEventListener('click', () => void refreshProcesses(true));

  byId<HTMLTableSectionElement>('proc-tbody').addEventListener('click', (event) => {
    const button = (event.target as HTMLElement).closest<HTMLButtonElement>('button[data-pid]');
    if (!button) return;

    const pid = Number(button.dataset['pid'] ?? 0);
    const name = button.dataset['name'] ?? `PID ${pid}`;
    if (!Number.isInteger(pid) || pid <= 0) return;

    void endProcess(pid, name);
  });
}

async function endProcess(pid: number, name: string): Promise<void> {
  setStatus(`Beende ${name} …`);
  try {
    const result = await api.monitor.killProcess(pid, name);
    if (result.ok) {
      setStatus(`${name} wurde beendet.`, 'ok');
      await refreshProcesses(true);
    } else if (result.error === 'Abgebrochen.') {
      setStatus('Beenden abgebrochen.');
    } else {
      setStatus(`${name}: ${result.error ?? 'Beenden fehlgeschlagen'}`, 'error');
    }
  } catch (error) {
    setStatus(`Beenden fehlgeschlagen: ${(error as Error).message}`, 'error');
  }
}

export async function refreshProcesses(force = false): Promise<void> {
  if (state.processLoading) return;
  if (!force && Date.now() - state.processLoadedAt < 2500) return;

  state.processLoading = true;
  try {
    const list = await api.monitor.processes();
    state.processes = list.processes;
    state.processTotal = list.total;
    state.processError = list.truncated
      ? 'Prozessliste ist nur unter Windows verfügbar.'
      : list.processes.length === 0
        ? 'Keine Prozesse gelesen.'
        : '';
    state.processLoadedAt = Date.now();
  } catch (error) {
    state.processError = (error as Error).message;
  } finally {
    state.processLoading = false;
  }

  renderProcessTable();
  renderDashboardProcesses();
}

function renderDashboardProcesses(): void {
  const host = byId('dash-process-list');
  setText('dash-process-total', state.processTotal > 0 ? `${formatCount(state.processTotal)} aktiv` : '–');

  if (state.processes.length === 0) {
    host.replaceChildren(
      el('li', 'placeholder', state.processError || 'Prozesse werden gelesen …'),
    );
    return;
  }

  const top = [...state.processes].sort((a, b) => b.cpuPercent - a.cpuPercent).slice(0, 6);
  const peak = Math.max(1, ...top.map((row) => row.cpuPercent));

  host.replaceChildren(
    ...top.map((row) => {
      const item = el('li');
      const nameWrap = el('span', 'mini-list__name');
      nameWrap.appendChild(el('i', 'dot dot--iris'));
      nameWrap.appendChild(el('span', undefined, row.name));
      item.appendChild(nameWrap);

      const bar = el('span', 'mini-list__bar');
      const fill = el('i');
      fill.style.width = `${clamp((row.cpuPercent / peak) * 100)}%`;
      bar.appendChild(fill);
      item.appendChild(bar);
      item.appendChild(el('b', undefined, `${row.cpuPercent.toFixed(0)} %`));
      item.title = `PID ${row.pid} · ${formatBytes(row.memoryBytes)} Arbeitsspeicher`;
      return item;
    }),
  );
}

function renderProcessTable(): void {
  const body = byId<HTMLTableSectionElement>('proc-tbody');
  setText(
    'proc-count',
    state.processTotal > 0
      ? `${formatCount(state.processTotal)} Prozesse · Top ${state.processes.length}`
      : '–',
  );

  const query = state.processQuery;
  let rows = state.processes;

  if (query) {
    rows = rows.filter(
      (row) => row.name.toLowerCase().includes(query) || String(row.pid).includes(query),
    );
  }

  const sorted = [...rows].sort((a, b) => {
    switch (state.processSort) {
      case 'memory':
        return b.memoryBytes - a.memoryBytes;
      case 'name':
        return a.name.localeCompare(b.name, 'de');
      case 'pid':
        return a.pid - b.pid;
      default:
        return b.cpuPercent - a.cpuPercent;
    }
  });

  if (sorted.length === 0) {
    const row = el('tr');
    const cell = el('td', 'placeholder', state.processError || 'Kein Prozess passt zum Filter.');
    cell.colSpan = 6;
    row.appendChild(cell);
    body.replaceChildren(row);
    return;
  }

  body.replaceChildren(
    ...sorted.map((row) => {
      const tr = el('tr');

      tr.appendChild(el('td', undefined, row.name));
      tr.appendChild(el('td', 'num mono', String(row.pid)));

      const cpuCell = el('td', 'num');
      const cpuWrap = el('span', 'cpu-cell');
      const mini = el('span', 'cpu-mini');
      const bar = el('i');
      bar.style.width = `${clamp(row.cpuPercent)}%`;
      mini.appendChild(bar);
      cpuWrap.appendChild(mini);
      cpuWrap.appendChild(el('span', undefined, formatPercent(row.cpuPercent, 1)));
      cpuCell.appendChild(cpuWrap);
      tr.appendChild(cpuCell);

      tr.appendChild(el('td', 'num', formatBytes(row.memoryBytes)));
      tr.appendChild(el('td', 'num', formatCount(row.threads)));

      const action = el('td', 'num');
      const guard = PROTECTED_PROCESSES.has(row.name.toLowerCase());
      const button = el('button', 'btn btn--kill', guard ? 'Geschützt' : 'Beenden');
      button.type = 'button';
      button.dataset['pid'] = String(row.pid);
      button.dataset['name'] = row.name;
      button.disabled = guard;
      if (guard) button.title = 'Geschützter Systemprozess – kann nicht beendet werden.';
      action.appendChild(button);
      tr.appendChild(action);

      return tr;
    }),
  );
}

/* ------------------------------------------------------------------ *
 * Dienste
 * ------------------------------------------------------------------ */

function wireServices(): void {
  byId<HTMLInputElement>('svc-search').addEventListener('input', (event) => {
    state.serviceQuery = (event.target as HTMLInputElement).value.trim().toLowerCase();
    renderServiceTable();
  });

  byId<HTMLSelectElement>('svc-filter').addEventListener('change', (event) => {
    state.serviceFilter = (event.target as HTMLSelectElement).value as ServiceFilter;
    renderServiceTable();
  });

  byId('svc-refresh').addEventListener('click', () => void refreshServices(true));
}

export async function refreshServices(force = false): Promise<void> {
  if (state.serviceLoading) return;
  if (!force && state.serviceLoaded) return;

  state.serviceLoading = true;
  try {
    const list = await api.monitor.services();
    state.services = list.services;
    state.serviceTotal = list.total;
    state.serviceError = list.services.length === 0 ? 'Keine Dienste gelesen (nur unter Windows).' : '';
    state.serviceLoaded = true;
  } catch (error) {
    state.serviceError = (error as Error).message;
  } finally {
    state.serviceLoading = false;
  }

  renderServiceTable();
}

function renderServiceTable(): void {
  const body = byId<HTMLTableSectionElement>('svc-tbody');
  setText(
    'svc-count',
    state.serviceTotal > 0 ? `${formatCount(state.serviceTotal)} Dienste` : '–',
  );

  const query = state.serviceQuery;
  const filter = state.serviceFilter;

  const rows = state.services.filter((service) => {
    if (filter === 'running' && service.state !== 'Running') return false;
    if (filter === 'stopped' && service.state !== 'Stopped') return false;
    if (!query) return true;
    return (
      service.displayName.toLowerCase().includes(query) ||
      service.name.toLowerCase().includes(query)
    );
  });

  if (rows.length === 0) {
    const row = el('tr');
    const cell = el('td', 'placeholder', state.serviceError || 'Kein Dienst passt zum Filter.');
    cell.colSpan = 5;
    row.appendChild(cell);
    body.replaceChildren(row);
    return;
  }

  body.replaceChildren(
    ...rows.map((service) => {
      const tr = el('tr');
      tr.appendChild(el('td', undefined, service.displayName));
      tr.appendChild(el('td', 'mono', service.name));

      const stateCell = el('td');
      const tone =
        service.state === 'Running'
          ? 'badge badge--ok'
          : service.state === 'Stopped'
            ? 'badge badge--muted'
            : 'badge badge--warn';
      stateCell.appendChild(el('span', tone, SERVICE_STATE[service.state] ?? service.state));
      tr.appendChild(stateCell);

      tr.appendChild(el('td', undefined, SERVICE_START[service.startMode] ?? service.startMode));
      tr.appendChild(el('td', 'num mono', service.pid > 0 ? String(service.pid) : '–'));
      return tr;
    }),
  );
}

/* ------------------------------------------------------------------ *
 * Werkzeuge
 * ------------------------------------------------------------------ */

function wireTools(): void {
  const open = async (tool: 'taskmanager' | 'resourcemonitor' | 'services'): Promise<void> => {
    const result = await api.monitor.openTool(tool);
    if (result.ok) setStatus('Windows-Werkzeug gestartet.', 'ok');
    else setStatus(result.error ?? 'Start fehlgeschlagen.', 'error');
  };

  byId('btn-open-taskmgr').addEventListener('click', () => void open('taskmanager'));
  byId('btn-open-resmon').addEventListener('click', () => void open('resourcemonitor'));
  byId('btn-open-services').addEventListener('click', () => void open('services'));
}

/* ------------------------------------------------------------------ *
 * Polling
 * ------------------------------------------------------------------ */

function ensurePolling(active: boolean): void {
  if (active) {
    void refreshProcesses();
    if (state.pollTimer === 0) {
      state.pollTimer = window.setInterval(() => {
        if (document.hidden) return;
        void refreshProcesses();
      }, 5000);
    }
  } else if (state.pollTimer !== 0) {
    window.clearInterval(state.pollTimer);
    state.pollTimer = 0;
  }
}
