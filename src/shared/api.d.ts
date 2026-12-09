/**
 * Ambiente Typdefinitionen (kein import/export auf Top-Level => global sichtbar).
 * Wird von Main-, Preload- und Renderer-Prozess gemeinsam genutzt.
 */

/** Ein Ordner, dessen Inhalt bereinigt werden darf. */
interface CleanTargetInfo {
  /** Stabile ID, die ueber IPC gereicht wird (nie ein roher Pfad!). */
  id: string;
  label: string;
  /** Aufgeloester absoluter Pfad. */
  path: string;
  /** Text fuer die Info-Box im UI. */
  info: string;
  /** Standardmaessig vorausgewaehlt? */
  recommended: boolean;
  /** Braucht in der Regel Administratorrechte. */
  requiresAdmin: boolean;
  /** Existiert der Ordner auf diesem System? */
  exists: boolean;
}

/** Ergebnis einer Groessenberechnung. */
interface ScanResult {
  id: string;
  path: string;
  exists: boolean;
  bytes: number;
  files: number;
  folders: number;
  /** Anzahl Eintraege, die nicht gelesen werden konnten (Rechte, Sperren). */
  unreadable: number;
  error?: string;
}

/** Ein uebersprungener Eintrag beim Loeschen. */
interface SkippedEntry {
  path: string;
  reason: string;
  code: string;
}

/** Ergebnis eines Bereinigungslaufs pro Ziel. */
interface CleanResult {
  id: string;
  path: string;
  freedBytes: number;
  deletedFiles: number;
  deletedFolders: number;
  /** Wegen Altersfilter bewusst behaltene Dateien. */
  keptByAge: number;
  /** Gekuerzte Liste (max. 200 Eintraege) fuer die UI-Ausgabe. */
  skipped: SkippedEntry[];
  skippedTotal: number;
  error?: string;
}

interface CleanOptions {
  /** Nur Dateien loeschen, die aelter als X Stunden sind. 0 = alle. */
  minAgeHours: number;
}

/** Ein Eintrag im Path-Locator. */
interface LocatorPath {
  id: string;
  label: string;
  path: string;
  info: string;
  kind: 'folder' | 'file';
  exists: boolean;
  /** Optionale Warnstufe fuer sensible Pfade (z. B. SSH). */
  sensitive: boolean;
}

interface DriveInfo {
  name: string;
  usedBytes: number;
  freeBytes: number;
  totalBytes: number;
}

interface SystemInfo {
  hostname: string;
  username: string;
  platform: string;
  release: string;
  arch: string;
  totalMemBytes: number;
  freeMemBytes: number;
  isElevated: boolean;
  versions: { electron: string; node: string; chrome: string; v8: string };
  drives: DriveInfo[];
  driveError?: string;
}

/* ------------------------------------------------------------------ *
 * NEXUS Monitor
 * ------------------------------------------------------------------ */

interface MonitorCpu {
  /** Gesamtauslastung 0 - 100. */
  usagePercent: number;
  perCore: number[];
  model: string;
  cores: number;
  logical: number;
  maxClockMhz: number;
}

interface MonitorGpu {
  name: string;
  /** null = kein Zaehler und kein Hersteller-Wert verfuegbar. */
  usagePercent: number | null;
  memoryUsedBytes: number | null;
  memoryTotalBytes: number | null;
  temperatureC: number | null;
  /** Woher die Werte kommen. 'none' = nur der Name ist bekannt. */
  source:
    | 'perf'
    | 'nvidia-smi'
    | 'amd-smi'
    | 'rocm-smi'
    | 'xpu-smi'
    | 'get-counter'
    | 'mixed'
    | 'none';
}

interface MonitorMemory {
  totalBytes: number;
  usedBytes: number;
  freeBytes: number;
  usagePercent: number;
  swapTotalBytes: number;
  swapUsedBytes: number;
}

interface MonitorDisk {
  name: string;
  label: string;
  totalBytes: number;
  usedBytes: number;
  freeBytes: number;
  usagePercent: number;
}

interface MonitorDiskIo {
  readBytesPerSec: number;
  writeBytesPerSec: number;
  activePercent: number;
}

interface MonitorNetwork {
  receivedBytesPerSec: number;
  sentBytesPerSec: number;
  linkSpeedBytesPerSec: number;
  activeInterfaces: number;
}

interface MonitorTemperature {
  label: string;
  celsius: number;
  source: string;
}

interface MonitorPower {
  watts: number;
  cpuWatts: number;
  gpuWatts: number;
  otherWatts: number;
  /** true = aus Auslastung und TDP geschaetzt, false = Hardware-Sensor. */
  estimated: boolean;
  source: string;
  batteryPercent: number | null;
  batteryCharging: boolean | null;
}

interface MonitorEnergy {
  /** Verbrauchte Energie seit dem Start der Live-Messung in Wattstunden. */
  sessionWh: number;
  averageWatts: number;
  peakWatts: number;
  seconds: number;
  startedAt: number;
  /** Summierte Netzwerk-Bytes seit dem Start der Live-Messung. */
  receivedTotalBytes: number;
  sentTotalBytes: number;
}

interface MonitorSnapshot {
  timestamp: number;
  cpu: MonitorCpu;
  gpus: MonitorGpu[];
  memory: MonitorMemory;
  disks: MonitorDisk[];
  diskIo: MonitorDiskIo;
  network: MonitorNetwork;
  temperatures: MonitorTemperature[];
  power: MonitorPower;
  energy: MonitorEnergy;
  uptimeSeconds: number;
  /** 'windows' = echte Sensoren, 'fallback' = reduzierte Messung. */
  sensorMode: 'windows' | 'fallback';
  notes: string[];
}

interface MonitorProcess {
  pid: number;
  name: string;
  cpuPercent: number;
  memoryBytes: number;
  threads: number;
  handles: number;
}

interface MonitorProcessList {
  processes: MonitorProcess[];
  total: number;
  sampledAt: number;
  /** true, wenn die Liste nicht vollstaendig gelesen werden konnte. */
  truncated: boolean;
}

interface MonitorService {
  name: string;
  displayName: string;
  state: string;
  startMode: string;
  pid: number;
}

interface MonitorServiceList {
  services: MonitorService[];
  total: number;
  sampledAt: number;
}

/** Fortschrittsmeldung vom Main- an den Renderer-Prozess. */
interface ProgressEvent {
  id: string;
  phase: 'scan' | 'clean';
  currentPath: string;
  files: number;
  bytes: number;
}

interface OperationOk {
  ok: boolean;
  error?: string;
}

/** Die einzige Bruecke zwischen Renderer und Node.js. */
interface DgknApi {
  cleaner: {
    listTargets(): Promise<CleanTargetInfo[]>;
    scan(ids: string[]): Promise<ScanResult[]>;
    confirm(summary: { count: number; bytes: number; minAgeHours: number }): Promise<boolean>;
    clean(ids: string[], options: CleanOptions): Promise<CleanResult[]>;
  };
  locator: {
    list(): Promise<LocatorPath[]>;
    /** Oeffnet den Ordner im Explorer (shell.openPath). */
    open(id: string): Promise<OperationOk>;
    /** Markiert den Eintrag im Explorer (shell.showItemInFolder). */
    reveal(id: string): Promise<OperationOk>;
    /** Legt den Pfad in die Zwischenablage. */
    copy(id: string): Promise<OperationOk>;
  };
  system: {
    info(): Promise<SystemInfo>;
  };
  monitor: {
    /** Startet die Live-Messung und registriert einen Listener. Liefert Abmeldefunktion. */
    subscribe(callback: (snapshot: MonitorSnapshot) => void): () => void;
    /** Startet die Messung (falls noetig) und liefert den letzten Stand. */
    snapshot(): Promise<MonitorSnapshot | null>;
    processes(): Promise<MonitorProcessList>;
    services(): Promise<MonitorServiceList>;
    /** Beendet einen Prozess nach nativer Bestaetigung. */
    killProcess(pid: number, name: string): Promise<OperationOk>;
    /** Oeffnet ein erlaubtes Windows-Werkzeug (Task-Manager, Resmon, Dienste). */
    openTool(tool: 'taskmanager' | 'resourcemonitor' | 'services'): Promise<OperationOk>;
  };
  /** Registriert einen Fortschritts-Listener, liefert die Abmeldefunktion zurueck. */
  onProgress(callback: (event: ProgressEvent) => void): () => void;
}

interface Window {
  readonly dgkn: DgknApi;
}
