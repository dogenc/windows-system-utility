/**
 * Kleine UI-Bibliothek fuer den Renderer.
 *
 * Bewusst ohne Framework: Das DOM wird ausschliesslich per createElement und
 * textContent aufgebaut. Pfade und Prozessnamen koennen dadurch niemals als
 * Markup interpretiert werden.
 */

export type Tone = 'mint' | 'ice' | 'iris' | 'amber' | 'rose';

export type ViewName = 'dashboard' | 'monitor' | 'energy' | 'cleaner' | 'paths';

/* ------------------------------------------------------------------ *
 * DOM
 * ------------------------------------------------------------------ */

const elementCache = new Map<string, HTMLElement>();

export function byId<T extends HTMLElement = HTMLElement>(id: string): T {
  const cached = elementCache.get(id);
  if (cached) return cached as T;

  const found = document.getElementById(id);
  if (!found) throw new Error(`Element #${id} fehlt im DOM`);
  elementCache.set(id, found);
  return found as T;
}

export function setText(id: string, value: string): void {
  const node = byId(id);
  if (node.textContent !== value) node.textContent = value;
}

export function setBar(id: string, percent: number): void {
  byId<HTMLElement>(id).style.width = `${clamp(percent)}%`;
}

export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

export function svgEl<K extends keyof SVGElementTagNameMap>(
  tag: K,
  attrs: Record<string, string> = {},
): SVGElementTagNameMap[K] {
  const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value);
  return node;
}

export function setStatus(message: string, tone: 'normal' | 'ok' | 'error' = 'normal'): void {
  const status = byId('status');
  status.textContent = message;
  status.className = tone === 'ok' ? 'status--ok' : tone === 'error' ? 'status--error' : '';
}

/* ------------------------------------------------------------------ *
 * Zahlen & Einheiten
 * ------------------------------------------------------------------ */

export function clamp(value: number, min = 0, max = 100): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const exponent = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  const value = bytes / 1024 ** exponent;
  const digits = exponent === 0 ? 0 : value >= 100 ? 0 : 1;
  return `${value.toFixed(digits)} ${units[exponent] ?? 'B'}`;
}

export function formatRate(bytesPerSecond: number): string {
  return `${formatBytes(bytesPerSecond)}/s`;
}

export function formatCount(value: number): string {
  return Math.round(value).toLocaleString('de-DE');
}

export function formatPercent(value: number | null | undefined, digits = 0): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '–';

  return `${value.toLocaleString('de-DE', {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  })} %`;
}

export function formatWatts(value: number): string {
  return `${value.toLocaleString('de-DE', { maximumFractionDigits: 1 })} W`;
}

export function formatWattHours(wh: number): string {
  if (wh < 1) return `${(wh * 1000).toFixed(0)} mWh`;
  if (wh < 1000) return `${wh.toFixed(1)} Wh`;
  return `${(wh / 1000).toFixed(2)} kWh`;
}

export function formatCurrency(value: number): string {
  return value.toLocaleString('de-DE', {
    style: 'currency',
    currency: 'EUR',
    minimumFractionDigits: 2,
    maximumFractionDigits: value > 0 && value < 1 ? 3 : 2,
  });
}

export function formatDuration(seconds: number): string {
  const total = Math.max(0, Math.round(seconds));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const secs = total % 60;

  if (hours > 0) return `${hours} h ${String(minutes).padStart(2, '0')} min`;
  if (minutes > 0) return `${minutes} min ${String(secs).padStart(2, '0')} s`;
  return `${secs} s`;
}

/* ------------------------------------------------------------------ *
 * Ring-Anzeigen
 * ------------------------------------------------------------------ */

export function updateRing(ring: HTMLElement, value: number, text?: string): void {
  const percent = clamp(value);
  const progress = ring.querySelector<SVGCircleElement>('.ring__progress');
  if (progress) progress.style.strokeDashoffset = String(100 - percent);

  const label = ring.querySelector<HTMLElement>('.ring__value');
  if (label) label.textContent = text ?? String(Math.round(percent));

  // Ohne Wert ergibt die Einheit "%" keinen Sinn.
  const unit = ring.querySelector<HTMLElement>('.ring__center span');
  if (unit) unit.style.visibility = text === '–' ? 'hidden' : '';

  ring.classList.toggle('is-warm', percent >= 70 && percent < 88);
  ring.classList.toggle('is-hot', percent >= 88);
}

/* ------------------------------------------------------------------ *
 * Sparkline
 * ------------------------------------------------------------------ */

export interface Spark {
  svg: SVGSVGElement;
  /** null = kein Messwert. Die Linie bekommt an dieser Stelle eine Luecke. */
  update(values: (number | null)[], max?: number): void;
}

let sparkCounter = 0;

export function createSpark(tone: Tone): Spark {
  sparkCounter++;
  const gradientId = `sparkGrad${sparkCounter}`;

  const svg = svgEl('svg', {
    class: `spark spark--${tone}`,
    viewBox: '0 0 100 32',
    preserveAspectRatio: 'none',
    'aria-hidden': 'true',
  });

  const defs = svgEl('defs');
  const gradient = svgEl('linearGradient', { id: gradientId, x1: '0', y1: '0', x2: '0', y2: '1' });
  gradient.appendChild(svgEl('stop', { offset: '0', 'stop-color': 'currentColor', 'stop-opacity': '0.26' }));
  gradient.appendChild(svgEl('stop', { offset: '1', 'stop-color': 'currentColor', 'stop-opacity': '0' }));
  defs.appendChild(gradient);

  const area = svgEl('path', { class: 'spark__area', fill: `url(#${gradientId})` });
  const line = svgEl('path', { class: 'spark__line', fill: 'none' });

  svg.appendChild(defs);
  svg.appendChild(area);
  svg.appendChild(line);

  const update = (values: (number | null)[], max?: number): void => {
    if (values.length === 0) {
      line.setAttribute('d', '');
      area.setAttribute('d', '');
      return;
    }

    const known = values.filter((value): value is number => value !== null && Number.isFinite(value));
    const peak = Math.max(max ?? 0, ...known);
    const ceiling = peak > 0 ? peak * 1.12 : 1;
    const step = values.length > 1 ? 100 / (values.length - 1) : 100;

    // Fehlende Werte teilen die Linie in Abschnitte. So entsteht eine Luecke
    // statt eines Absturzes auf null.
    const segments: { x: number; y: number }[][] = [];
    let current: { x: number; y: number }[] = [];

    values.forEach((value, index) => {
      if (value === null || !Number.isFinite(value)) {
        if (current.length > 0) segments.push(current);
        current = [];
        return;
      }

      const x = values.length > 1 ? index * step : 50;
      const y = 30 - clamp(value / ceiling, 0, 1) * 28;
      current.push({ x, y });
    });
    if (current.length > 0) segments.push(current);

    const lineParts: string[] = [];
    const areaParts: string[] = [];

    for (const segment of segments) {
      const first = segment[0];
      const last = segment[segment.length - 1];
      if (!first || !last) continue;

      if (segment.length === 1) {
        // Ein einzelner Messwert hat keine Linie. Ein kurzer Strich bleibt sichtbar.
        lineParts.push(`M${first.x.toFixed(2)},${first.y.toFixed(2)} l0.8,0`);
        continue;
      }

      const points = segment.map((point) => `${point.x.toFixed(2)},${point.y.toFixed(2)}`);
      lineParts.push(`M${points.join(' L')}`);
      areaParts.push(
        `M${points.join(' L')} L${last.x.toFixed(2)},32 L${first.x.toFixed(2)},32 Z`,
      );
    }

    line.setAttribute('d', lineParts.join(' '));
    area.setAttribute('d', areaParts.join(' '));
  };

  return { svg, update };
}

/* ------------------------------------------------------------------ *
 * Messwert-Speicher
 * ------------------------------------------------------------------ */

const HISTORY_LIMIT = 90;
const snapshotListeners = new Set<(snapshot: MonitorSnapshot) => void>();

let history: MonitorSnapshot[] = [];
let latestSnapshot: MonitorSnapshot | null = null;

export function onSnapshot(listener: (snapshot: MonitorSnapshot) => void): () => void {
  snapshotListeners.add(listener);
  if (latestSnapshot) listener(latestSnapshot);
  return () => {
    snapshotListeners.delete(listener);
  };
}

export function pushSnapshot(snapshot: MonitorSnapshot): void {
  latestSnapshot = snapshot;
  history.push(snapshot);
  if (history.length > HISTORY_LIMIT) history.shift();

  for (const listener of snapshotListeners) {
    try {
      listener(snapshot);
    } catch (error) {
      console.error('Snapshot-Listener fehlgeschlagen:', error);
    }
  }
}

export function getSnapshot(): MonitorSnapshot | null {
  return latestSnapshot;
}

export function getHistory(): readonly MonitorSnapshot[] {
  return history;
}

/* ------------------------------------------------------------------ *
 * Navigation
 * ------------------------------------------------------------------ */

let activeView: ViewName = 'dashboard';

export function getActiveView(): ViewName {
  return activeView;
}

export function setActiveView(view: ViewName): void {
  activeView = view;
}
