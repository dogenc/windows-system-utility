/**
 * Energie & Netzwerk – Verbrauch, Sitzungsbilanz, Kostenrechner, Volumen.
 *
 * Der Strompreis und die taegliche Nutzungsdauer werden lokal gespeichert.
 * Alle Betraege sind Naeherungen auf Basis des aktuellen Messwerts.
 */

import {
  byId,
  createSpark,
  formatBytes,
  formatCurrency,
  formatDuration,
  formatRate,
  formatWattHours,
  getActiveView,
  getHistory,
  getSnapshot,
  onSnapshot,
  setBar,
  setText,
  type Spark,
  type ViewName,
} from './ui.js';

const STORAGE_KEY = 'dgkn.energy.settings.v1';
const DEFAULT_PRICE = 0.32;
const DEFAULT_HOURS = 8;

interface EnergySettings {
  pricePerKwh: number;
  hoursPerDay: number;
}

let settings: EnergySettings = loadSettings();
let powerSpark: Spark | null = null;
let netSpark: Spark | null = null;

function loadSettings(): EnergySettings {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return { pricePerKwh: DEFAULT_PRICE, hoursPerDay: DEFAULT_HOURS };

    const parsed = JSON.parse(raw) as Partial<EnergySettings>;
    const price = Number(parsed.pricePerKwh);
    const hours = Number(parsed.hoursPerDay);

    return {
      pricePerKwh: Number.isFinite(price) && price >= 0 ? price : DEFAULT_PRICE,
      hoursPerDay: Number.isFinite(hours) && hours >= 0 && hours <= 24 ? hours : DEFAULT_HOURS,
    };
  } catch {
    return { pricePerKwh: DEFAULT_PRICE, hoursPerDay: DEFAULT_HOURS };
  }
}

function saveSettings(): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
  } catch {
    /* Speichern ist optional – die Ansicht funktioniert auch ohne. */
  }
}

export function initPower(): void {
  powerSpark = createSpark('amber');
  byId('en-power-spark').replaceChildren(powerSpark.svg);

  netSpark = createSpark('ice');
  byId('en-net-spark').replaceChildren(netSpark.svg);

  const priceInput = byId<HTMLInputElement>('en-price');
  const hoursInput = byId<HTMLInputElement>('en-hours');

  priceInput.value = String(settings.pricePerKwh);
  hoursInput.value = String(settings.hoursPerDay);

  priceInput.addEventListener('input', () => {
    const value = Number(priceInput.value);
    if (Number.isFinite(value) && value >= 0) {
      settings.pricePerKwh = value;
      saveSettings();
      renderCosts();
    }
  });

  hoursInput.addEventListener('input', () => {
    const value = Number(hoursInput.value);
    if (Number.isFinite(value) && value >= 0 && value <= 24) {
      settings.hoursPerDay = value;
      saveSettings();
      renderCosts();
    }
  });

  onSnapshot((snapshot) => {
    if (getActiveView() === 'energy') render(snapshot);
  });
}

export function powerViewChanged(view: ViewName): void {
  if (view !== 'energy') return;
  const snapshot = getSnapshot();
  if (snapshot) render(snapshot);
}

function render(snapshot: MonitorSnapshot): void {
  const power = snapshot.power;
  const energy = snapshot.energy;

  setText('en-watts', Math.round(power.watts).toLocaleString('de-DE'));
  setText('en-source', power.source);
  setText('en-source-pill', power.estimated ? 'Schätzung' : 'Hardware-Sensor');
  setText('en-sensor', power.estimated ? 'TDP-Modell' : 'Hardware');

  const totalPart = Math.max(1, power.cpuWatts + power.gpuWatts + power.otherWatts);
  setBar('en-bar-cpu', (power.cpuWatts / totalPart) * 100);
  setBar('en-bar-gpu', (power.gpuWatts / totalPart) * 100);
  setBar('en-bar-other', (power.otherWatts / totalPart) * 100);
  setText('en-bar-cpu-val', `${power.cpuWatts.toFixed(0)} W`);
  setText('en-bar-gpu-val', `${power.gpuWatts.toFixed(0)} W`);
  setText('en-bar-other-val', `${power.otherWatts.toFixed(0)} W`);

  setText('en-session', formatWattHours(energy.sessionWh));
  setText('en-avg', `${Math.round(energy.averageWatts)} W`);
  setText('en-peak', `${Math.round(energy.peakWatts)} W`);
  setText('en-duration', formatDuration(energy.seconds));

  setText(
    'en-battery',
    power.batteryPercent === null
      ? '–'
      : `${power.batteryPercent} %${power.batteryCharging === true ? ' · lädt' : ''}`,
  );

  renderCosts();

  setText('en-down-rate', formatRate(snapshot.network.receivedBytesPerSec));
  setText('en-up-rate', formatRate(snapshot.network.sentBytesPerSec));
  setText('en-down-total', `${formatBytes(energy.receivedTotalBytes)} in dieser Sitzung`);
  setText('en-up-total', `${formatBytes(energy.sentTotalBytes)} in dieser Sitzung`);
  setText(
    'en-link',
    snapshot.network.linkSpeedBytesPerSec > 0
      ? `Link ${formatBytes(snapshot.network.linkSpeedBytesPerSec)}/s`
      : `${snapshot.network.activeInterfaces} Adapter`,
  );

  const history = getHistory();
  powerSpark?.update(history.map((sample) => sample.power.watts), 120);
  netSpark?.update(
    history.map((sample) => sample.network.receivedBytesPerSec + sample.network.sentBytesPerSec),
  );

  renderCosts(snapshot);
}

function renderCosts(snapshot = getSnapshot()): void {
  if (!snapshot) {
    setText('en-cost-session', '–');
    setText('en-cost-day', '–');
    setText('en-cost-month', '–');
    setText('en-cost-year', '–');
    setText('en-cost-24', '–');
    return;
  }

  const price = settings.pricePerKwh;
  const watts = snapshot.power.watts;
  const hours = settings.hoursPerDay;

  const sessionKwh = snapshot.energy.sessionWh / 1000;
  const dailyKwh = (watts * hours) / 1000;
  const fullDayKwh = (watts * 24) / 1000;

  setText('en-cost-session', formatCurrency(sessionKwh * price));
  setText('en-cost-day', formatCurrency(dailyKwh * price));
  setText('en-cost-month', formatCurrency(dailyKwh * 30.44 * price));
  setText('en-cost-year', formatCurrency(dailyKwh * 365 * price));
  setText('en-cost-24', formatCurrency(fullDayKwh * price));
}
