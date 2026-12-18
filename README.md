<h1 align="center">
  <img src="docs/readme/banner.png" width="100%" alt="WSU – Windows System Utility · DGKN@Labs">
</h1>

<p align="center">
  <strong>Windows System Utility &ndash; Telemetrie, Bereinigung und Entwicklerpfade in einer App</strong>
</p>

<p align="center">
  <a href="package.json"><img src="docs/readme/version.svg" alt="VERSION 1.2.2"></a>
  <a href="package.json"><img src="docs/readme/language.svg" alt="TypeScript 5"></a>
  <a href="#schnellstart"><img src="docs/readme/windows.svg" alt="Windows 10 / 11"></a>
  <a href="package.json"><img src="docs/readme/electron.svg" alt="Electron 43"></a>
  <a href="LICENSE"><img src="docs/readme/license.svg" alt="MIT"></a>
</p>

<p align="center"><a href="#module">Module</a> · <a href="#screenshots">Screenshots</a> · <a href="#schnellstart">Schnellstart</a></p>

---

## Module

| Modul | Beschreibung |
| --- | --- |
| **Übersicht** | Live-Kacheln für CPU, GPU, Arbeitsspeicher und Systemlaufwerk mit Ring-Anzeige und 90-Sekunden-Verlauf. |
| **WSU Monitor** | Task-Manager mit Live-Werten, Per-Core-Auslastung, Temperaturen, Grafikkarten, Programmen und Diensten. |
| **Energie & Netzwerk** | Verbrauch in Watt, Sitzungsbilanz, Kostenrechner für Strompreis und Nutzungsdauer, Download-/Upload-Volumen. |
| **Temp-Cleaner** | Bereinigt Windows-Temp, User-Temp, Caches und Shader mit einem Klick. Zeigt vorher Dateizahl und Größe. |
| **Path-Locator** | Listet Entwickler- und Systempfade mit Existenz-Check. Öffnen, Aufdecken oder Kopieren per Knopfdruck. |

## Screenshots

<p align="center">
  <img src="assets/screenshot-splash-v2.png" alt="Startbildschirm (Splashscreen)" width="49%" />
</p>

<p align="center">
  <img src="assets/screenshot-dashboard-v2.png" alt="Übersicht mit Live-Telemetrie" width="49%" />
  <img src="assets/screenshot-monitor-v2.png" alt="WSU Monitor mit CPU, GPU und Sensoren" width="49%" />
</p>

<p align="center">
  <img src="assets/screenshot-processes-v2.png" alt="Programme mit CPU- und Speicherverbrauch" width="49%" />
  <img src="assets/screenshot-energy-v2.png" alt="Energie- und Netzwerkrechner" width="49%" />
</p>

<p align="center">
  <img src="assets/screenshot-cleaner-v2.png" alt="Temp-Cleaner mit Größe pro Ziel" width="49%" />
  <img src="assets/screenshot-paths-v2.png" alt="Path-Locator mit System- und Entwicklerpfaden" width="49%" />
</p>

### WSU Monitor

Unter Windows läuft ein einzelner, dauerhafter PowerShell-Agent. Er liest die
Performance-Counter im 1,5-Sekunden-Takt und liefert eine JSON-Zeile pro Messung:

- **CPU** – Gesamtauslastung, jeder Kern einzeln, Modell, Kerne, Threads, Takt
- **GPU** – Auslastung, VRAM, Temperatur. Fehlen die Performance-Counter oder die Temperatursensoren, liefert das Hersteller-Werkzeug die Werte: `nvidia-smi` (NVIDIA), `amd-smi` oder `rocm-smi` (AMD), `xpu-smi` (Intel). Zuletzt versucht die App den Windows-Counter. Die App zeigt die Quelle an.
- **Arbeitsspeicher** – belegt, frei, Auslagerungsdatei
- **Datenträger** – Kapazität je Laufwerk, Lesen/Schreiben pro Sekunde, Aktivität
- **Netzwerk** – Empfangen/Senden pro Sekunde, Link-Geschwindigkeit
- **Temperaturen** – OpenHardwareMonitor, LibreHardwareMonitor oder ACPI-Zonen
- **Leistung** – Watt gesamt mit Aufteilung nach CPU, GPU und System
- **Programme** – Top-Prozesse nach CPU und Arbeitsspeicher, Beenden mit Bestätigung
- **Dienste** – Status und Starttyp aller Dienste, Filter nach „läuft“ und „gestoppt“

Fällt der Agent aus (Richtlinie, fehlende WMI-Klasse), misst der Main-Prozess
weiter über Node.js. Die Oberfläche bleibt bedienbar und markiert die
Einschränkung.

Fehlt ein einzelner Wert (GPU-Auslastung, VRAM, Temperatur), zeigt die App
„nicht verfügbar“ statt einer Null. So ist ein fehlender Sensor nicht von
einer echten Null zu unterscheiden. Im Verlauf bleibt die Stelle leer: Die
Linie bekommt eine Lücke statt eines Absturzes auf null.

Watt-Werte sind eine Schätzung aus Auslastung und TDP. Liegt ein
Batterie-Sensor vor, wird dessen gemessene Entladeleistung verwendet.

### Energie & Netzwerk

Der Rechner nutzt den aktuellen Messwert und einen speicherbaren Strompreis:

```
Tageskosten = Leistung (W) × Nutzung (h) ÷ 1000 × Preis (€/kWh)
```

Zusätzlich zeigt die Ansicht den Sitzungsverbrauch in Wh, Durchschnitt und
Spitzenlast sowie das summierte Download- und Upload-Volumen. Netzwerk- und
Energiewerte werden im Main-Prozess aufsummiert, nicht im Renderer.

### Temp-Cleaner

Registrierte Ziele: Benutzer-Temp, System-Temp, INetCache, CrashDumps,
DirectX-Shader-Cache, Windows-Fehlerberichte, npm-Cache und
Windows-Update-Downloads. Vor dem Löschen fragt ein nativer Dialog nach.

> Für `C:\Windows\Temp` und `SoftwareDistribution\Download` die App als
> **Administrator** starten. Ohne Elevation werden geschützte Dateien
> übersprungen &ndash; die App bricht nicht ab.

---

## Schnellstart

```bash
npm install
npm start
```

### Skripte

| Skript | Wirkung |
| --- | --- |
| `npm run build` | Kompiliert Main, Preload und Renderer nach `dist/` |
| `npm start` | Build + App starten |
| `npm run dev` | Build + App mit DevTools |
| `npm run typecheck` | Nur Typprüfung (strict) |
| `npm run icon` | Regeneriert `assets/icon.png` und `assets/icon.ico` |
| `npm run dist` | Installer + Portable-EXE bauen (NSIS) |

---

## Projektstruktur

```
system-utility-by-dgkn/
├── assets/                 Logo, ICO, PNG und Screenshots
├── scripts/                Icon-Renderer, Asset-Kopie, Clean
├── src/
│   ├── main/
│   │   ├── main.ts         Fenster, Allowlist, fs-Walker, IPC
│   │   └── monitor.ts      PowerShell-Agent, Prozesse, Dienste, Energie
│   ├── preload/preload.ts  ContextBridge
│   ├── renderer/
│   │   ├── index.html      UI-Gerüst (strikte CSP)
│   │   ├── styles.css      Design System (Glas, Aurora-Palette)
│   │   ├── renderer.ts     Shell, Cleaner, Path-Locator
│   │   ├── monitor.ts      Live-Ansichten, Programme, Dienste
│   │   ├── power.ts        Energie- und Kostenrechner
│   │   ├── ui.ts           DOM-Helfer, Sparklines, Messwert-Speicher
│   │   ├── splash.html     Splashscreen
│   │   └── splash.css      Splash-Styling
│   └── shared/
│       ├── api.d.ts        Typen für alle Prozesse
│       └── channels.ts     IPC-Kanalnamen
├── package.json
└── tsconfig.*.json
```

---

## Sicherheitsmodell

- **Context Isolation** + **Sandbox** &ndash; kein `nodeIntegration`
- **Strikte CSP** im Renderer (`default-src 'none'`)
- **IPC nur über IDs** &ndash; der Renderer sendet keine rohen Dateipfade oder Befehle
- **Allowlist im Main-Prozess** &ndash; Löschziele und Werkzeuge sind fest registriert
- **Blockliste** für kritische Systempfade
- **Symlinks/Junctions** werden beim Löschen nicht verfolgt
- **Prozess beenden** nur nach nativer Bestätigung; Kernprozesse sind gesperrt
- **Externe Werkzeuge** nur über feste Namen (`taskmgr.exe`, `resmon.exe`, `mmc.exe`)
- Prozessnamen für den Dialog werden erneut aus Windows gelesen, nicht aus der UI

---

## Build & Release

```bash
npm run dist
```

Ausgabe landet in `release/`. Der NSIS-Installer erlaubt benutzerdefinierte
Installationspfade und erstellt Desktop- und Startmenü-Verknüpfungen. Für den
Portable-Build wird zusätzlich eine einzelne EXE erzeugt.

---

## Lizenz

[MIT](LICENSE) &copy; DGKN@Labs
