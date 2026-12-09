/**
 * NEXUS Monitor – Live-Telemetrie fuer CPU, GPU, Arbeitsspeicher,
 * Datentraeger, Netzwerk, Temperaturen und Leistungsaufnahme.
 *
 * Aufbau:
 *  1. Unter Windows laeuft EIN persistenter PowerShell-Prozess. Er liest die
 *     Performance-Counter im Sekundentakt und schreibt eine JSON-Zeile pro
 *     Messung. Das ist deutlich guenstiger als PowerShell pro Messung neu zu
 *     starten (jeder Start kostet ~300 ms und einen Prozess).
 *  2. Faellt der Agent aus (keine WMI-Daten, Policy-Sperre), liefert der
 *     Node-Fallback weiter CPU- und Speicherwerte. Die Oberflaeche bleibt
 *     dadurch immer bedienbar – Sensoren werden nur als "nicht verfuegbar"
 *     markiert.
 *  3. Energie und Netzwerk-Volumen werden im Main-Prozess aufsummiert.
 *     So bleibt die Sitzungsbilanz unabhaengig von der UI bestehen.
 *
 * Sicherheit: Der Renderer sendet nur Prozess-IDs. Namen werden beim Beenden
 * erneut aus dem Betriebssystem gelesen, nie aus der UI uebernommen.
 */

import { BrowserWindow, dialog } from 'electron';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import * as os from 'node:os';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const IS_WINDOWS = process.platform === 'win32';

/** Messintervall des PowerShell-Agenten. */
const SAMPLE_MS = 1500;
/** Ab dieser Luecke uebernimmt der Node-Fallback. */
const AGENT_TIMEOUT_MS = 6000;
const MAX_RESTARTS = 5;

/* ------------------------------------------------------------------ *
 * Rohdaten des PowerShell-Agenten (bewusst tolerant typisiert)
 * ------------------------------------------------------------------ */

interface AgentMemory {
  total?: number;
  free?: number;
  swapTotal?: number;
  swapFree?: number;
}

interface AgentVolume {
  name?: string;
  label?: string;
  total?: number;
  free?: number;
}

interface AgentGpu {
  name?: string;
  usage?: number | null;
  memoryTotal?: number | null;
  memoryUsed?: number | null;
  temp?: number | null;
  source?: string;
}

interface AgentTemperature {
  label?: string;
  value?: number;
  source?: string;
}

interface AgentPower {
  watts?: number;
  cpuWatts?: number;
  gpuWatts?: number;
  otherWatts?: number;
  estimated?: boolean;
  source?: string;
  batteryPercent?: number | null;
  batteryCharging?: boolean | null;
}

interface AgentPayload {
  ts?: number;
  cpu?: { usage?: number; perCore?: number[]; model?: string; cores?: number; logical?: number; maxClock?: number } | null;
  mem?: AgentMemory | null;
  volumes?: AgentVolume[];
  disk?: { read?: number; write?: number; active?: number } | null;
  net?: { rx?: number; tx?: number; speed?: number; count?: number } | null;
  gpus?: AgentGpu[];
  temps?: AgentTemperature[];
  power?: AgentPower | null;
}

/* ------------------------------------------------------------------ *
 * Hilfsfunktionen
 * ------------------------------------------------------------------ */

function clamp(value: number, min = 0, max = 100): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
}

function num(value: unknown, fallback = 0): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

function nullableNum(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

const GPU_SOURCES = new Set<string>([
  'perf',
  'nvidia-smi',
  'amd-smi',
  'rocm-smi',
  'xpu-smi',
  'get-counter',
  'mixed',
]);

/* ------------------------------------------------------------------ *
 * PowerShell-Agent (laeuft dauerhaft, liefert JSON-Zeilen)
 * ------------------------------------------------------------------ */

const AGENT_SCRIPT = `
$ErrorActionPreference = 'SilentlyContinue'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

$proc = Get-CimInstance Win32_Processor | Select-Object -First 1
$cores = 1
$logical = 1
$maxClock = 0.0
$model = [string]$env:PROCESSOR_IDENTIFIER
if ($proc) {
  if ($proc.NumberOfCores) { $cores = [int]$proc.NumberOfCores }
  if ($proc.NumberOfLogicalProcessors) { $logical = [int]$proc.NumberOfLogicalProcessors }
  if ($proc.MaxClockSpeed) { $maxClock = [double]$proc.MaxClockSpeed }
  if ($proc.Name) { $model = [string]$proc.Name }
}

$battery = Get-CimInstance Win32_Battery | Select-Object -First 1
$hasBattery = $false
if ($battery) { $hasBattery = $true }

$tdp = 65.0
if ($hasBattery) { $tdp = [Math]::Min(60.0, 15.0 + 3.4 * $cores) }
else { $tdp = [Math]::Min(200.0, 35.0 + 8.5 * $cores) }
$baseW = 12.0
if ($hasBattery) { $baseW = 7.0 }

$gpuMaxW = 110.0
$disp = Get-CimInstance Win32_VideoController |
  Where-Object { $_.Name -notmatch 'Basic Display|Remote|Meta' } |
  Select-Object -First 1
if ($disp -and ($disp.Name -match 'Intel|UHD|Iris|Radeon\\(TM\\) Graphics|Vega [0-9]|Radeon Graphics')) {
  $gpuMaxW = 28.0
}

# Hersteller-Werkzeuge als Rueckfallebene: sie liefern auch dann Werte,
# wenn die GPU-Performance-Counter deaktiviert sind oder der Treiber keine
# Temperaturen ueber WMI bereitstellt.
function Get-GpuVendor([string]$gpuName) {
  if ($gpuName -match 'NVIDIA') { return 'nvidia' }
  if ($gpuName -match 'AMD|Radeon|ATI') { return 'amd' }
  if ($gpuName -match 'Intel|Arc|Iris|UHD') { return 'intel' }
  return 'other'
}

function Get-Value($node) {
  if ($null -eq $node) { return $null }
  if ($node -is [System.Management.Automation.PSCustomObject] -or $node -is [hashtable]) {
    if ($null -ne $node.value) {
      $parsed = 0.0
      if ([double]::TryParse([string]$node.value, [ref]$parsed)) { return $parsed }
    }
    return $null
  }
  $parsed = 0.0
  if ([double]::TryParse([string]$node, [ref]$parsed)) { return $parsed }
  return $null
}

function Get-Bytes($node) {
  $value = Get-Value $node
  if ($null -eq $value) { return $null }
  $unit = ''
  if ($node -is [System.Management.Automation.PSCustomObject] -or $node -is [hashtable]) {
    if ($node.unit) { $unit = [string]$node.unit }
  }
  if ($unit -match '^B$|byte') { return $value }
  if ($unit -match 'KB') { return $value * 1KB }
  if ($unit -match 'GB') { return $value * 1GB }
  return $value * 1MB
}

function Set-GpuValues($gpu, $usage, $temp, $used, $total, [string]$source, [bool]$counterPresent) {
  $provided = $false
  if ($null -ne $usage -and -not $counterPresent) {
    $gpu.usage = [Math]::Min(100.0, [double]$usage)
    $provided = $true
  }
  # Hersteller-Werkzeuge kennen den echten VRAM; Win32_VideoController
  # meldet bei grossen Karten oft nur 4 GB. Deshalb haben sie Vorrang.
  if ($null -ne $used) {
    $gpu.memoryUsed = [double]$used
    $provided = $true
  }
  if ($null -ne $total -and [double]$total -gt 0) {
    $gpu.memoryTotal = [double]$total
    $provided = $true
  }
  if ($null -ne $temp -and $gpu.temp -eq $null) {
    $gpu.temp = [double]$temp
    $provided = $true
  }
  if ($provided) {
    if ($gpu.source -eq 'perf') { $gpu.source = 'mixed' }
    elseif ($gpu.source -eq 'none') { $gpu.source = $source }
  }
  return $provided
}

function Find-MetricValue($node, [string[]]$patterns, [string[]]$blocked) {
  if ($null -eq $node) { return $null }
  if ($node -is [System.Collections.IEnumerable] -and -not ($node -is [string])) {
    foreach ($item in $node) {
      $found = Find-MetricValue $item $patterns $blocked
      if ($null -ne $found) { return $found }
    }
    return $null
  }
  if ($node -is [System.Management.Automation.PSCustomObject]) {
    foreach ($prop in $node.PSObject.Properties) {
      $name = [string]$prop.Name
      $isBlocked = $false
      foreach ($block in $blocked) {
        if ($name -match $block) { $isBlocked = $true; break }
      }
      if (-not $isBlocked) {
        foreach ($pattern in $patterns) {
          if ($name -match $pattern) {
            $parsed = 0.0
            if ([double]::TryParse([string]$prop.Value, [ref]$parsed)) { return $parsed }
          }
        }
      }
      $found = Find-MetricValue $prop.Value $patterns $blocked
      if ($null -ne $found) { return $found }
    }
  }
  return $null
}

$nvPath = $null
try {
  foreach ($candidate in @(
    (Join-Path $env:SystemRoot 'System32\\nvidia-smi.exe'),
    (Join-Path $env:ProgramFiles 'NVIDIA Corporation\\NVSMI\\nvidia-smi.exe')
  )) {
    if (Test-Path $candidate) { $nvPath = $candidate; break }
  }
} catch { }
if (-not $nvPath) {
  $nvCmd = Get-Command -Name 'nvidia-smi.exe', 'nvidia-smi' -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($nvCmd) { $nvPath = $nvCmd.Source }
}

$amdPath = $null
$amdCmd = Get-Command -Name 'amd-smi.exe', 'amd-smi' -ErrorAction SilentlyContinue | Select-Object -First 1
if ($amdCmd) { $amdPath = $amdCmd.Source }

$rocmPath = $null
$rocmCmd = Get-Command -Name 'rocm-smi.exe', 'rocm-smi' -ErrorAction SilentlyContinue | Select-Object -First 1
if ($rocmCmd) { $rocmPath = $rocmCmd.Source }

$intelPath = $null
try {
  foreach ($candidate in @(
    (Join-Path $env:ProgramFiles 'Intel\\XPU Manager\\xpu-smi.exe'),
    (Join-Path $env:ProgramFiles 'Intel\\XPU Manager\\bin\\xpu-smi.exe')
  )) {
    if (Test-Path $candidate) { $intelPath = $candidate; break }
  }
} catch { }
if (-not $intelPath) {
  $intelCmd = Get-Command -Name 'xpu-smi.exe', 'xpu-smi' -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($intelCmd) { $intelPath = $intelCmd.Source }
}

$smiTick = 0
$nvFails = 0
$amdFails = 0
$rocmFails = 0
$intelFails = 0

while ($true) {
  $p = [ordered]@{
    ts = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
    cpu = $null
    mem = $null
    volumes = @()
    disk = $null
    net = $null
    gpus = @()
    temps = @()
    power = $null
  }

  try {
    $perf = @(Get-CimInstance Win32_PerfFormattedData_PerfOS_Processor)
    $totalRow = $perf | Where-Object { $_.Name -eq '_Total' } | Select-Object -First 1
    $coreRows = @($perf | Where-Object { $_.Name -match '^[0-9]+$' } | Sort-Object { [int]$_.Name })
    $coreValues = @()
    foreach ($row in $coreRows) { $coreValues += [double]$row.PercentProcessorTime }
    $usage = 0.0
    if ($totalRow) { $usage = [double]$totalRow.PercentProcessorTime }
    $p.cpu = @{
      usage = $usage
      perCore = $coreValues
      model = $model
      cores = $cores
      logical = $logical
      maxClock = $maxClock
    }
  } catch { }

  try {
    $osInfo = Get-CimInstance Win32_OperatingSystem
    $p.mem = @{
      total = [double]$osInfo.TotalVisibleMemorySize * 1024
      free = [double]$osInfo.FreePhysicalMemory * 1024
      swapTotal = [double]$osInfo.TotalVirtualMemorySize * 1024
      swapFree = [double]$osInfo.FreeVirtualMemory * 1024
    }
  } catch { }

  try {
    $volumes = @()
    foreach ($v in @(Get-CimInstance Win32_LogicalDisk -Filter 'DriveType=3')) {
      $volumes += @{
        name = [string]$v.DeviceID
        label = [string]$v.VolumeName
        total = [double]$v.Size
        free = [double]$v.FreeSpace
      }
    }
    $p.volumes = $volumes
  } catch { }

  try {
    $diskRow = Get-CimInstance Win32_PerfFormattedData_PerfDisk_PhysicalDisk |
      Where-Object { $_.Name -eq '_Total' } |
      Select-Object -First 1
    if ($diskRow) {
      $p.disk = @{
        read = [double]$diskRow.DiskReadBytesPerSec
        write = [double]$diskRow.DiskWriteBytesPerSec
        active = [Math]::Min(100.0, [double]$diskRow.PercentDiskTime)
      }
    }
  } catch { }

  try {
    $rx = 0.0
    $tx = 0.0
    $speed = 0.0
    $count = 0
    foreach ($nic in @(Get-CimInstance Win32_PerfFormattedData_Tcpip_NetworkInterface)) {
      if ($nic.Name -match 'Loopback|isatap|Teredo|Pseudo|WAN Miniport') { continue }
      $rx += [double]$nic.BytesReceivedPerSec
      $tx += [double]$nic.BytesSentPerSec
      $speed += [double]$nic.CurrentBandwidth
      $count++
    }
    $p.net = @{ rx = $rx; tx = $tx; speed = $speed; count = $count }
  } catch { }

  $gpus = @()
  $hasEngineCounter = $false
  try {
    foreach ($vc in @(Get-CimInstance Win32_VideoController)) {
      if ($vc.Name -match 'Basic Display|Remote') { continue }
      $vram = $null
      if ($vc.AdapterRAM -and [double]$vc.AdapterRAM -gt 0) { $vram = [double]$vc.AdapterRAM }
      $gpus += @{
        name = [string]$vc.Name
        usage = $null
        memoryTotal = $vram
        memoryUsed = $null
        temp = $null
        source = 'none'
      }
    }

    $sum3d = 0.0
    foreach ($engine in @(Get-CimInstance Win32_PerfFormattedData_GPUPerformanceCounters_GPUEngine)) {
      $hasEngineCounter = $true
      if ($engine.Name -match 'engtype_3D') { $sum3d += [double]$engine.UtilizationPercentage }
    }

    $dedicated = 0.0
    foreach ($memRow in @(Get-CimInstance Win32_PerfFormattedData_GPUPerformanceCounters_GPUAdapterMemory)) {
      $dedicated = [Math]::Max($dedicated, [double]$memRow.DedicatedUsage)
    }

    if ($gpus.Count -gt 0 -and $hasEngineCounter) {
      $gpus[0].usage = [Math]::Min(100.0, $sum3d)
      $gpus[0].source = 'perf'
      if ($dedicated -gt 0) { $gpus[0].memoryUsed = $dedicated }
    }
    $p.gpus = $gpus
  } catch { }

  # Rueckfallebene fuer alle Hersteller. Nur fragen, wenn Counter fehlen,
  # keine GPU erkannt wurde oder eine Temperatur fehlt. Hoechstens alle
  # vier Runden, damit kein Prozess dauerhaft gestartet wird.
  $smiTick++
  $needFallback = $false
  if ($gpus.Count -eq 0) { $needFallback = $true }
  elseif (-not $hasEngineCounter) { $needFallback = $true }
  elseif (@($gpus | Where-Object { $_.temp -eq $null }).Count -gt 0) { $needFallback = $true }

  if ($needFallback -and ($smiTick -eq 1 -or ($smiTick % 4) -eq 0)) {
    $nvTargets = @($gpus | Where-Object { (Get-GpuVendor $_.name) -eq 'nvidia' })
    $amdTargets = @($gpus | Where-Object { (Get-GpuVendor $_.name) -eq 'amd' })
    $intelTargets = @($gpus | Where-Object { (Get-GpuVendor $_.name) -eq 'intel' })

    # NVIDIA
    if ($nvPath -and ($nvTargets.Count -gt 0 -or $gpus.Count -eq 0)) {
      try {
        $nvLines = @(& $nvPath '--query-gpu=name,utilization.gpu,memory.used,memory.total,temperature.gpu' '--format=csv,noheader,nounits' 2>$null)
        $nvOk = $false
        $nvPos = 0

        foreach ($line in $nvLines) {
          $parts = @($line -split ',')
          if ($parts.Count -lt 5) { continue }

          $nvName = ([string]$parts[0]).Trim()
          $nvUsage = ([string]$parts[1]).Trim()
          $nvUsed = ([string]$parts[2]).Trim()
          $nvTotal = ([string]$parts[3]).Trim()
          $nvTemp = ([string]$parts[4]).Trim()

          $target = $gpus | Where-Object { $_.name -eq $nvName } | Select-Object -First 1
          if (-not $target) { $target = $gpus | Where-Object { (Get-GpuVendor $_.name) -eq 'nvidia' } | Select-Object -First 1 }
          if (-not $target -and $nvPos -lt $gpus.Count) { $target = $gpus[$nvPos] }

          if (-not $target) {
            $target = @{ name = $nvName; usage = $null; memoryTotal = $null; memoryUsed = $null; temp = $null; source = 'nvidia-smi' }
            $gpus += $target
          }

          $nvProvided = $false
          if (-not $hasEngineCounter -and $nvUsage -notmatch 'N/A') {
            $target.usage = [Math]::Min(100.0, [double]$nvUsage)
            $nvProvided = $true
          }
          if ($nvUsed -notmatch 'N/A') {
            $target.memoryUsed = [double]$nvUsed * 1MB
            $nvProvided = $true
          }
          if ($nvTotal -notmatch 'N/A') {
            $target.memoryTotal = [double]$nvTotal * 1MB
            $nvProvided = $true
          }
          if ($target.temp -eq $null -and $nvTemp -notmatch 'N/A') {
            $target.temp = [double]$nvTemp
            $nvProvided = $true
          }

          if ($nvProvided) {
            if ($target.source -eq 'perf') { $target.source = 'mixed' }
            elseif ($target.source -eq 'none') { $target.source = 'nvidia-smi' }
          }

          $nvOk = $true
          $nvPos++
        }

        if ($nvOk) { $nvFails = 0 } else { $nvFails++ }
      } catch {
        $nvFails++
      }

      if ($nvFails -ge 3) { $nvPath = $null }
    }

    # AMD: amd-smi (ROCm), danach rocm-smi.
    if ($amdTargets.Count -gt 0) {
      $amdGpu = $amdTargets[0]
      $amdDone = $false

      if ($amdPath) {
        try {
          $amdRaw = (& $amdPath 'metric' '--json' 2>$null | Out-String)
          if ($amdRaw -match 'gpu_data') {
            $amdData = $amdRaw | ConvertFrom-Json
            $amdRow = @($amdData.gpu_data)[0]
            if ($amdRow) {
              $amdUsage = $null
              if ($amdRow.usage) { $amdUsage = Get-Value $amdRow.usage.gfx_activity }
              if ($null -eq $amdUsage -and $amdRow.activity) { $amdUsage = Get-Value $amdRow.activity.gfx_activity }

              $amdTemp = $null
              if ($amdRow.temperature) {
                $amdTemp = Get-Value $amdRow.temperature.edge
                if ($null -eq $amdTemp) { $amdTemp = Get-Value $amdRow.temperature.hotspot_temperature }
                if ($null -eq $amdTemp) { $amdTemp = Get-Value $amdRow.temperature.temperature }
              }

              $amdMem = $null
              if ($amdRow.mem_usage) { $amdMem = $amdRow.mem_usage }
              elseif ($amdRow.vram) { $amdMem = $amdRow.vram }
              elseif ($amdRow.fb_memory_usage) { $amdMem = $amdRow.fb_memory_usage }

              $amdUsed = $null
              $amdTotal = $null
              if ($amdMem) {
                $amdUsed = Get-Bytes $amdMem.used_vram
                if ($null -eq $amdUsed) { $amdUsed = Get-Bytes $amdMem.vram_used }
                if ($null -eq $amdUsed) { $amdUsed = Get-Bytes $amdMem.used }
                $amdTotal = Get-Bytes $amdMem.total_vram
                if ($null -eq $amdTotal) { $amdTotal = Get-Bytes $amdMem.vram_total }
                if ($null -eq $amdTotal) { $amdTotal = Get-Bytes $amdMem.total }
              }

              if (Set-GpuValues $amdGpu $amdUsage $amdTemp $amdUsed $amdTotal 'amd-smi' $hasEngineCounter) {
                $amdDone = $true
                $amdFails = 0
              }
            }
          }
        } catch {
          $amdFails++
        }
        if ($amdFails -ge 3) { $amdPath = $null }
      }

      if (-not $amdDone -and $rocmPath) {
        try {
          $rocmRaw = (& $rocmPath '--showuse' '--showtemp' '--showmeminfo' 'vram' '--json' 2>$null | Out-String)
          $rocmData = $rocmRaw | ConvertFrom-Json
          $rocmCard = $null
          foreach ($prop in $rocmData.PSObject.Properties) {
            if ($prop.Name -match '^(card|GPU\\[)') { $rocmCard = $prop.Value; break }
          }
          if ($rocmCard) {
            $rocmUsage = $null
            $rocmTemp = $null
            $rocmUsed = $null
            $rocmTotal = $null
            if ($rocmCard.'GPU use (%)') { $rocmUsage = [double]$rocmCard.'GPU use (%)' }
            if ($rocmCard.'Temperature (Sensor edge) (C)') { $rocmTemp = [double]$rocmCard.'Temperature (Sensor edge) (C)' }
            elseif ($rocmCard.'Temperature (Sensor junction) (C)') { $rocmTemp = [double]$rocmCard.'Temperature (Sensor junction) (C)' }
            if ($rocmCard.'VRAM Total Used Memory (B)') { $rocmUsed = [double]$rocmCard.'VRAM Total Used Memory (B)' }
            if ($rocmCard.'VRAM Total Memory (B)') { $rocmTotal = [double]$rocmCard.'VRAM Total Memory (B)' }

            if (Set-GpuValues $amdGpu $rocmUsage $rocmTemp $rocmUsed $rocmTotal 'rocm-smi' $hasEngineCounter) {
              $rocmFails = 0
            }
          }
        } catch {
          $rocmFails++
        }
        if ($rocmFails -ge 3) { $rocmPath = $null }
      }
    }

    # Intel: xpu-smi (Intel XPU Manager).
    if ($intelTargets.Count -gt 0 -and $intelPath) {
      try {
        $intelRaw = (& $intelPath 'stats' '-d' '0' '-j' 2>$null | Out-String)
        $intelData = $intelRaw | ConvertFrom-Json
        $intelUsage = Find-MetricValue $intelData @('^gpu_util(ization)?$', 'gpu_util', 'utilization') @('mem', 'memory', 'power', 'bandwidth')
        $intelTemp = Find-MetricValue $intelData @('^gpu_temp(erature)?$', 'gpu_temp', 'temperature') @('mem', 'memory', 'threshold', 'max', 'min')
        $intelUsed = Find-MetricValue $intelData @('mem_used', 'memory_used', 'vram_used', 'used_memory') @('util', 'bandwidth', 'throughput')
        $intelTotal = Find-MetricValue $intelData @('mem_size', 'memory_size', 'vram_total', 'mem_total', 'total_memory') @('util', 'bandwidth', 'throughput')
        if ($null -ne $intelUsed) { $intelUsed = [double]$intelUsed * 1MB }
        if ($null -ne $intelTotal) { $intelTotal = [double]$intelTotal * 1MB }

        if (Set-GpuValues $intelTargets[0] $intelUsage $intelTemp $intelUsed $intelTotal 'xpu-smi' $hasEngineCounter) {
          $intelFails = 0
        }
      } catch {
        $intelFails++
      }
      if ($intelFails -ge 3) { $intelPath = $null }
    }

    # Letzter Versuch ohne Hersteller-Tool: der Windows-Counter liefert
    # manchmal Werte, wenn die WMI-Klasse fehlt.
    if (-not $hasEngineCounter -and $gpus.Count -gt 0) {
      try {
        $counter = Get-Counter '\\GPU Engine(*)\\Utilization Percentage' -ErrorAction SilentlyContinue
        $counterSum = 0.0
        $counterSeen = $false
        foreach ($sample in @($counter.CounterSamples)) {
          if ($sample.InstanceName -match 'engtype_3D') {
            $counterSum += [double]$sample.CookedValue
            $counterSeen = $true
          }
        }
        if ($counterSeen) {
          $gpus[0].usage = [Math]::Min(100.0, $counterSum)
          if ($gpus[0].source -eq 'none') { $gpus[0].source = 'get-counter' }
          elseif ($gpus[0].source -eq 'perf') { $gpus[0].source = 'mixed' }
        }
      } catch { }
    }

    $p.gpus = $gpus
  }

  try {
    $temps = @()
    $sensorSets = @(
      @(Get-CimInstance -Namespace 'root/OpenHardwareMonitor' -ClassName Sensor),
      @(Get-CimInstance -Namespace 'root/LibreHardwareMonitor' -ClassName Sensor)
    )
    foreach ($set in $sensorSets) {
      foreach ($sensor in $set) {
        if ($temps.Count -ge 8) { break }
        if ($sensor.SensorType -ne 'Temperature') { continue }
        $value = [double]$sensor.Value
        if ($value -le 0 -or $value -gt 130) { continue }
        $temps += @{ label = [string]$sensor.Name; value = [Math]::Round($value, 1); source = 'Hardware-Sensor' }
      }
    }
    $p.temps = $temps
  } catch { }

  if ($p.temps.Count -eq 0) {
    try {
      $temps = @()
      foreach ($zone in @(Get-CimInstance -Namespace 'root/wmi' -ClassName MSAcpi_ThermalZoneTemperature)) {
        $celsius = ([double]$zone.CurrentTemperature / 10.0) - 273.15
        if ($celsius -le 0 -or $celsius -gt 130) { continue }
        $temps += @{ label = [string]$zone.InstanceName; value = [Math]::Round($celsius, 1); source = 'ACPI' }
      }
      $p.temps = $temps
    } catch { }
  }

  $cpuPercent = 0.0
  if ($p.cpu) { $cpuPercent = [double]$p.cpu.usage }
  $gpuPercent = 0.0
  if ($p.gpus.Count -gt 0) { $gpuPercent = [double]$p.gpus[0].usage }
  $diskActive = 0.0
  if ($p.disk) { $diskActive = [double]$p.disk.active }

  $cpuWatts = [Math]::Round($tdp * (0.18 + 0.82 * ($cpuPercent / 100.0)), 1)
  $gpuWatts = [Math]::Round($gpuMaxW * (0.06 + 0.94 * ($gpuPercent / 100.0)), 1)
  $diskWatts = [Math]::Round([Math]::Min(6.0, ($diskActive / 100.0) * 6.0), 1)
  $otherWatts = [Math]::Round($baseW + $diskWatts, 1)
  $totalWatts = [Math]::Round($cpuWatts + $gpuWatts + $otherWatts, 1)
  $estimated = $true
  $source = 'TDP-Modell (Schätzung)'
  $batteryPercent = $null
  $batteryCharging = $null

  try {
    if ($hasBattery) {
      $batteryNow = Get-CimInstance Win32_Battery | Select-Object -First 1
      if ($batteryNow) { $batteryPercent = [int]$batteryNow.EstimatedChargeRemaining }
    }
    $status = Get-CimInstance -Namespace 'root/wmi' -ClassName BatteryStatus | Select-Object -First 1
    if ($status) {
      $batteryCharging = [bool]$status.PowerOnline
      if (-not $status.PowerOnline -and [double]$status.DischargeRate -gt 0) {
        $totalWatts = [Math]::Round([double]$status.DischargeRate / 1000.0, 1)
        $estimated = $false
        $source = 'Batterie-Sensor (gemessen)'
      }
    }
  } catch { }

  $p.power = @{
    watts = $totalWatts
    cpuWatts = $cpuWatts
    gpuWatts = $gpuWatts
    otherWatts = $otherWatts
    estimated = $estimated
    source = $source
    batteryPercent = $batteryPercent
    batteryCharging = $batteryCharging
  }

  try {
    $p | ConvertTo-Json -Depth 6 -Compress
    [Console]::Out.Flush()
  } catch { }

  Start-Sleep -Milliseconds ${SAMPLE_MS}
}
`;

/* ------------------------------------------------------------------ *
 * Einmalige PowerShell-Aufrufe (Prozesse, Dienste)
 * ------------------------------------------------------------------ */

const PROCESS_SCRIPT = `
$ErrorActionPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$logical = 1
$cpu = Get-CimInstance Win32_Processor | Select-Object -First 1
if ($cpu -and $cpu.NumberOfLogicalProcessors) { $logical = [int]$cpu.NumberOfLogicalProcessors }

$rows = @()
foreach ($x in @(Get-CimInstance Win32_PerfFormattedData_PerfProc_Process)) {
  if ([int]$x.IDProcess -le 4) { continue }
  if ($x.Name -eq '_Total' -or $x.Name -eq 'Idle') { continue }
  $rows += [PSCustomObject]@{
    pid = [int]$x.IDProcess
    name = ([string]$x.Name -replace '#[0-9]*$', '')
    cpuPercent = [Math]::Round([double]$x.PercentProcessorTime / $logical, 1)
    memoryBytes = [double]$x.WorkingSetPrivate
    threads = [int]$x.ThreadCount
    handles = [int]$x.HandleCount
  }
}

$byCpu = @($rows | Sort-Object cpuPercent -Descending | Select-Object -First 45)
$byMemory = @($rows | Sort-Object memoryBytes -Descending | Select-Object -First 15)
$merged = @($byCpu + $byMemory | Sort-Object pid -Unique | Sort-Object cpuPercent -Descending)
$result = @{ total = $rows.Count; processes = $merged }
$result | ConvertTo-Json -Depth 4 -Compress
`;

const SERVICE_SCRIPT = `
$ErrorActionPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$rows = @()
foreach ($s in @(Get-CimInstance Win32_Service | Sort-Object DisplayName)) {
  $rows += [PSCustomObject]@{
    name = [string]$s.Name
    displayName = [string]$s.DisplayName
    state = [string]$s.State
    startMode = [string]$s.StartMode
    pid = [int]$s.ProcessId
  }
}
@{ total = $rows.Count; services = $rows } | ConvertTo-Json -Depth 4 -Compress
`;

async function runPowerShell(script: string, timeoutMs = 15_000): Promise<string> {
  if (!IS_WINDOWS) throw new Error('Diese Funktion steht nur unter Windows zur Verfuegung.');

  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  const { stdout } = await execFileAsync(
    'powershell.exe',
    ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
    { timeout: timeoutMs, windowsHide: true, maxBuffer: 12 * 1024 * 1024 },
  );

  return stdout.replace(/^\uFEFF/, '').trim();
}

function parseJson<T>(text: string): T {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) throw new Error('PowerShell lieferte keine verwertbare Antwort.');
  return JSON.parse(text.slice(start, end + 1)) as T;
}

/* ------------------------------------------------------------------ *
 * Prozesse & Dienste
 * ------------------------------------------------------------------ */

/** Kernprozesse, die die App niemals beenden darf. */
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

export async function readProcesses(): Promise<MonitorProcessList> {
  const empty: MonitorProcessList = {
    processes: [],
    total: 0,
    sampledAt: Date.now(),
    truncated: !IS_WINDOWS,
  };

  if (!IS_WINDOWS) return empty;

  try {
    const parsed = parseJson<{ total?: number; processes?: MonitorProcess[] }>(
      await runPowerShell(PROCESS_SCRIPT),
    );

    const list = (parsed.processes ?? []).map((row) => ({
      pid: num(row.pid),
      name: String(row.name ?? '?'),
      cpuPercent: clamp(num(row.cpuPercent)),
      memoryBytes: Math.max(0, num(row.memoryBytes)),
      threads: Math.max(0, num(row.threads)),
      handles: Math.max(0, num(row.handles)),
    }));

    return {
      processes: list,
      total: num(parsed.total, list.length),
      sampledAt: Date.now(),
      truncated: false,
    };
  } catch {
    return empty;
  }
}

export async function readServices(): Promise<MonitorServiceList> {
  const empty: MonitorServiceList = { services: [], total: 0, sampledAt: Date.now() };
  if (!IS_WINDOWS) return empty;

  try {
    const parsed = parseJson<{ total?: number; services?: MonitorService[] }>(
      await runPowerShell(SERVICE_SCRIPT),
    );

    const list = (parsed.services ?? []).map((row) => ({
      name: String(row.name ?? ''),
      displayName: String(row.displayName ?? row.name ?? ''),
      state: String(row.state ?? 'Unknown'),
      startMode: String(row.startMode ?? 'Unknown'),
      pid: num(row.pid),
    }));

    return { services: list, total: num(parsed.total, list.length), sampledAt: Date.now() };
  } catch {
    return empty;
  }
}

/** Liest den echten Prozessnamen – die UI-Angabe wird nur als Fallback benutzt. */
async function resolveProcessName(pid: number, fallback: string): Promise<string> {
  if (!IS_WINDOWS) return fallback;

  try {
    const script = `
$ErrorActionPreference = 'SilentlyContinue'
$p = Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}' | Select-Object -First 1
if ($p) { $p.Name } else { '' }
`;
    const name = (await runPowerShell(script, 6000)).split(/\r?\n/)[0]?.trim() ?? '';
    return name.length > 0 ? name : fallback;
  } catch {
    return fallback;
  }
}

export async function killProcess(pid: number, hintName: string): Promise<OperationOk> {
  if (!IS_WINDOWS) return { ok: false, error: 'Nur unter Windows verfuegbar.' };
  if (!Number.isInteger(pid) || pid <= 4) return { ok: false, error: 'Ungueltige Prozess-ID.' };

  const name = await resolveProcessName(pid, hintName || `PID ${pid}`);
  if (PROTECTED_PROCESSES.has(name.toLowerCase())) {
    return { ok: false, error: `${name} ist ein geschuetzter Systemprozess.` };
  }

  const options = {
    type: 'warning' as const,
    buttons: ['Abbrechen', 'Prozess beenden'],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
    title: 'Prozess beenden',
    message: `„${name}“ (PID ${pid}) beenden?`,
    detail:
      'Der Prozess wird sofort beendet. Nicht gespeicherte Daten dieses Programms gehen verloren.',
  };

  const parent = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];
  const box = parent
    ? await dialog.showMessageBox(parent, options)
    : await dialog.showMessageBox(options);

  if (box.response !== 1) return { ok: false, error: 'Abgebrochen.' };

  try {
    await execFileAsync('taskkill', ['/PID', String(pid), '/T', '/F'], {
      windowsHide: true,
      timeout: 10_000,
    });
    return { ok: true };
  } catch (error) {
    const message = error instanceof Error ? error.message : 'taskkill fehlgeschlagen';
    return { ok: false, error: message };
  }
}

/** Oeffnet ein erlaubtes Windows-Werkzeug. Keine freien Kommandozeilen. */
export async function openSystemTool(
  tool: 'taskmanager' | 'resourcemonitor' | 'services',
): Promise<OperationOk> {
  if (!IS_WINDOWS) return { ok: false, error: 'Nur unter Windows verfuegbar.' };

  const commands: Record<typeof tool, [string, string[]]> = {
    taskmanager: ['taskmgr.exe', []],
    resourcemonitor: ['resmon.exe', []],
    services: ['mmc.exe', ['services.msc']],
  };

  const entry = commands[tool];
  if (!entry) return { ok: false, error: 'Unbekanntes Werkzeug.' };

  try {
    const child = spawn(entry[0], entry[1], { detached: true, stdio: 'ignore', windowsHide: false });
    child.unref();
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : 'Start fehlgeschlagen' };
  }
}

/* ------------------------------------------------------------------ *
 * Live-Service
 * ------------------------------------------------------------------ */

type SnapshotBody = Omit<MonitorSnapshot, 'energy'>;

export class TelemetryService {
  private agent: ChildProcess | null = null;
  private agentBuffer = '';
  private agentRestartTimer: NodeJS.Timeout | null = null;
  private watchdog: NodeJS.Timeout | null = null;
  private running = false;
  private restarts = 0;
  private lastAgentAt = 0;
  private agentPayload: AgentPayload | null = null;

  private listeners = new Set<(snapshot: MonitorSnapshot) => void>();
  private latest: MonitorSnapshot | null = null;

  private prevCpu = os.cpus();
  private lastPublishAt = 0;
  private sessionStart = Date.now();
  private sessionSeconds = 0;
  private sessionWh = 0;
  private peakWatts = 0;
  private rxTotal = 0;
  private txTotal = 0;

  /** Registriert einen Listener. Liefert die Abmeldefunktion. */
  subscribe(listener: (snapshot: MonitorSnapshot) => void): () => void {
    this.listeners.add(listener);
    if (this.latest) listener(this.latest);
    return () => this.listeners.delete(listener);
  }

  current(): MonitorSnapshot | null {
    return this.latest;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.sessionStart = Date.now();

    this.spawnAgent();
    this.publish(this.agentPayload);

    this.watchdog = setInterval(() => {
      if (Date.now() - this.lastAgentAt > AGENT_TIMEOUT_MS) {
        this.agentPayload = null;
        this.publish(null);
      }
    }, SAMPLE_MS);
  }

  stop(): void {
    this.running = false;

    if (this.watchdog) clearInterval(this.watchdog);
    this.watchdog = null;

    if (this.agentRestartTimer) clearTimeout(this.agentRestartTimer);
    this.agentRestartTimer = null;

    this.disposeAgent();
  }

  /* ---------------------------- Agent ---------------------------- */

  private spawnAgent(): void {
    if (!IS_WINDOWS || !this.running || this.agent) return;

    try {
      const encoded = Buffer.from(AGENT_SCRIPT, 'utf16le').toString('base64');
      const child = spawn(
        'powershell.exe',
        ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
        { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] },
      );

      this.agent = child;
      child.stdout?.setEncoding('utf8');
      child.stdout?.on('data', (chunk: string) => this.ingest(chunk));
      child.stderr?.on('data', () => {
        /* Diagnoseausgaben verwerfen – der Watchdog erkennt Ausfaelle. */
      });

      child.on('error', () => {
        this.agent = null;
      });

      child.on('exit', () => {
        this.agent = null;
        this.agentPayload = null;
        this.lastAgentAt = 0;
        this.scheduleRestart();
      });
    } catch {
      this.agent = null;
    }
  }

  private scheduleRestart(): void {
    if (!this.running || this.restarts >= MAX_RESTARTS || this.agentRestartTimer) return;

    this.restarts++;
    this.agentRestartTimer = setTimeout(() => {
      this.agentRestartTimer = null;
      this.spawnAgent();
    }, 4000);
  }

  private disposeAgent(): void {
    const child = this.agent;
    this.agent = null;
    this.agentPayload = null;
    this.agentBuffer = '';
    if (child && !child.killed) {
      try {
        child.kill();
      } catch {
        /* Prozess war bereits weg. */
      }
    }
  }

  private ingest(chunk: string): void {
    this.agentBuffer += chunk;

    // Schutz gegen unbegrenztes Wachstum bei unerwarteter Ausgabe.
    if (this.agentBuffer.length > 256_000) this.agentBuffer = '';

    const lines = this.agentBuffer.split(/\r?\n/);
    this.agentBuffer = lines.pop() ?? '';

    for (const raw of lines) {
      const line = raw.replace(/^\uFEFF/, '').trim();
      if (!line.startsWith('{')) continue;

      try {
        const payload = JSON.parse(line) as AgentPayload;
        this.agentPayload = payload;
        this.lastAgentAt = Date.now();
        this.restarts = 0;
        this.publish(payload);
      } catch {
        /* Teilzeile oder Stoerung – naechste Zeile versuchen. */
      }
    }
  }

  /* ---------------------------- Messung ---------------------------- */

  private readNodeCpu(): { usage: number; perCore: number[] } {
    const current = os.cpus();
    const previous = this.prevCpu;
    const perCore: number[] = [];
    let idleTicks = 0;
    let totalTicks = 0;

    for (let index = 0; index < current.length; index++) {
      const now = current[index];
      const before = previous[index] ?? now;
      if (!now || !before) {
        perCore.push(0);
        continue;
      }

      const deltaIdle = now.times.idle - before.times.idle;
      const deltaTotal =
        now.times.user -
        before.times.user +
        (now.times.nice - before.times.nice) +
        (now.times.sys - before.times.sys) +
        (now.times.irq - before.times.irq) +
        deltaIdle;

      idleTicks += deltaIdle;
      totalTicks += deltaTotal;
      perCore.push(deltaTotal > 0 ? clamp(100 * (deltaTotal - deltaIdle) / deltaTotal) : 0);
    }

    this.prevCpu = current;
    return { usage: totalTicks > 0 ? clamp(100 * (totalTicks - idleTicks) / totalTicks) : 0, perCore };
  }

  private compose(payload: AgentPayload | null, now: number): SnapshotBody {
    const nodeCpu = this.readNodeCpu();
    const usage = clamp(num(payload?.cpu?.usage, nodeCpu.usage));
    const perCore = (payload?.cpu?.perCore ?? nodeCpu.perCore).map((value) => clamp(num(value)));

    const memTotal = Math.max(1, num(payload?.mem?.total, os.totalmem()));
    const memFree = clamp(num(payload?.mem?.free, os.freemem()), 0, memTotal);
    const swapTotal = Math.max(0, num(payload?.mem?.swapTotal));
    const swapFree = clamp(num(payload?.mem?.swapFree), 0, swapTotal > 0 ? swapTotal : 0);

    const disks: MonitorDisk[] = (payload?.volumes ?? [])
      .map((volume) => {
        const totalBytes = Math.max(0, num(volume.total));
        const freeBytes = clamp(num(volume.free), 0, totalBytes);
        return {
          name: String(volume.name ?? '?'),
          label: String(volume.label ?? ''),
          totalBytes,
          freeBytes,
          usedBytes: Math.max(0, totalBytes - freeBytes),
          usagePercent: totalBytes > 0 ? clamp(100 * (totalBytes - freeBytes) / totalBytes) : 0,
        };
      })
      .filter((disk) => disk.totalBytes > 0);

    const gpus: MonitorGpu[] = (payload?.gpus ?? []).map((gpu) => {
      const usage = nullableNum(gpu.usage);
      const source = String(gpu.source ?? '');

      return {
        name: String(gpu.name ?? 'GPU'),
        usagePercent: usage === null ? null : clamp(usage),
        memoryUsedBytes: nullableNum(gpu.memoryUsed),
        memoryTotalBytes: nullableNum(gpu.memoryTotal),
        temperatureC: nullableNum(gpu.temp),
        source: GPU_SOURCES.has(source) ? (source as MonitorGpu['source']) : 'none',
      };
    });

    const temperatures: MonitorTemperature[] = (payload?.temps ?? [])
      .map((sensor) => ({
        label: String(sensor.label ?? 'Sensor'),
        celsius: num(sensor.value),
        source: String(sensor.source ?? 'ACPI'),
      }))
      .filter((sensor) => sensor.celsius > 0 && sensor.celsius < 130)
      .slice(0, 8);

    const power: MonitorPower = payload?.power
      ? {
          watts: Math.max(0, num(payload.power.watts)),
          cpuWatts: Math.max(0, num(payload.power.cpuWatts)),
          gpuWatts: Math.max(0, num(payload.power.gpuWatts)),
          otherWatts: Math.max(0, num(payload.power.otherWatts)),
          estimated: payload.power.estimated !== false,
          source: String(payload.power.source ?? 'TDP-Modell'),
          batteryPercent: nullableNum(payload.power.batteryPercent),
          batteryCharging:
            payload.power.batteryCharging === null || payload.power.batteryCharging === undefined
              ? null
              : Boolean(payload.power.batteryCharging),
        }
      : this.estimatePower(usage, gpus[0]?.usagePercent ?? 0);

    const notes: string[] = [];
    if (!IS_WINDOWS) notes.push('Live-Sensoren stehen nur unter Windows zur Verfuegung.');
    else if (!payload) notes.push('Sensor-Agent nicht erreichbar – reduzierte Messung aktiv.');
    if (temperatures.length === 0) {
      notes.push('Temperatur nicht verfuegbar: kein ACPI-, Hardware- oder Hersteller-Sensor.');
    }
    if (gpus.length === 0) {
      notes.push('GPU-Daten nicht verfuegbar: kein Performance-Counter und kein Hersteller-Tool.');
    } else {
      if (gpus.every((gpu) => gpu.temperatureC === null)) {
        notes.push('GPU-Temperatur nicht verfuegbar: der Treiber meldet keinen Sensor.');
      }
      if (gpus.some((gpu) => gpu.source !== 'perf' && gpu.source !== 'none')) {
        notes.push(
          'GPU-Werte stammen ganz oder teilweise aus einem Hersteller-Tool (nvidia-smi, amd-smi, xpu-smi).',
        );
      }
    }
    if (power.estimated) notes.push('Watt-Werte sind aus Auslastung und TDP geschaetzt.');

    return {
      timestamp: now,
      cpu: {
        usagePercent: usage,
        perCore,
        model: String(payload?.cpu?.model ?? os.cpus()[0]?.model ?? 'Unbekannte CPU'),
        cores: Math.max(1, num(payload?.cpu?.cores, os.cpus().length)),
        logical: Math.max(1, num(payload?.cpu?.logical, os.cpus().length)),
        maxClockMhz: Math.max(0, num(payload?.cpu?.maxClock)),
      },
      gpus,
      memory: {
        totalBytes: memTotal,
        freeBytes: memFree,
        usedBytes: Math.max(0, memTotal - memFree),
        usagePercent: clamp(100 * (memTotal - memFree) / memTotal),
        swapTotalBytes: swapTotal,
        swapUsedBytes: Math.max(0, swapTotal - swapFree),
      },
      disks,
      diskIo: {
        readBytesPerSec: Math.max(0, num(payload?.disk?.read)),
        writeBytesPerSec: Math.max(0, num(payload?.disk?.write)),
        activePercent: clamp(num(payload?.disk?.active)),
      },
      network: {
        receivedBytesPerSec: Math.max(0, num(payload?.net?.rx)),
        sentBytesPerSec: Math.max(0, num(payload?.net?.tx)),
        linkSpeedBytesPerSec: Math.max(0, num(payload?.net?.speed)),
        activeInterfaces: Math.max(0, num(payload?.net?.count)),
      },
      temperatures,
      power,
      uptimeSeconds: Math.max(0, os.uptime()),
      sensorMode: payload ? 'windows' : 'fallback',
      notes,
    };
  }

  private estimatePower(cpuUsage: number, gpuUsage: number): MonitorPower {
    const cpuWatts = round1(65 * (0.2 + 0.8 * (cpuUsage / 100)));
    const gpuWatts = round1(35 * (0.05 + 0.95 * (gpuUsage / 100)));
    const otherWatts = 14;

    return {
      watts: round1(cpuWatts + gpuWatts + otherWatts),
      cpuWatts,
      gpuWatts,
      otherWatts,
      estimated: true,
      source: 'TDP-Schätzung',
      batteryPercent: null,
      batteryCharging: null,
    };
  }

  private publish(payload: AgentPayload | null): void {
    const now = Date.now();
    const deltaSeconds =
      this.lastPublishAt > 0 ? Math.min(10, Math.max(0, (now - this.lastPublishAt) / 1000)) : 0;

    const body = this.compose(payload, now);

    if (deltaSeconds > 0) {
      this.sessionSeconds += deltaSeconds;
      this.sessionWh += (body.power.watts * deltaSeconds) / 3600;
      this.rxTotal += body.network.receivedBytesPerSec * deltaSeconds;
      this.txTotal += body.network.sentBytesPerSec * deltaSeconds;
      this.peakWatts = Math.max(this.peakWatts, body.power.watts);
    }
    this.lastPublishAt = now;

    const averageWatts =
      this.sessionSeconds > 0 ? round1(this.sessionWh / (this.sessionSeconds / 3600)) : body.power.watts;

    const snapshot: MonitorSnapshot = {
      ...body,
      energy: {
        sessionWh: round1(this.sessionWh),
        averageWatts,
        peakWatts: round1(this.peakWatts),
        seconds: Math.round(this.sessionSeconds),
        startedAt: this.sessionStart,
        receivedTotalBytes: Math.round(this.rxTotal),
        sentTotalBytes: Math.round(this.txTotal),
      },
    };

    this.latest = snapshot;
    for (const listener of this.listeners) {
      try {
        listener(snapshot);
      } catch {
        /* Ein fehlerhafter Listener darf die Messung nicht stoppen. */
      }
    }
  }
}
