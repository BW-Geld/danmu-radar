param(
  [int]$Port = 7788,
  [string]$StartCommand = '',
  [string]$DataDir = '',
  [int]$IntervalSec = 60,
  [int]$StoppedPauseMin = 10,
  [int]$MaxStartsPerHour = 3,
  [switch]$Once
)

$ErrorActionPreference = 'Continue'
$root = Split-Path -Parent $PSScriptRoot
if (-not $DataDir) { $DataDir = Join-Path $root 'data' }
if (-not $StartCommand) {
  $StartCommand = 'wscript.exe "' + (Join-Path $root '弹幕雷达启动程序.vbs') + '"'
}
if ($StartCommand -match '\.(cmd|bat)$') {
  $StartCommand = 'cmd.exe /c "' + $StartCommand + '"'
}
if ($StartCommand -match '\.vbs$') {
  $StartCommand = 'wscript.exe "' + $StartCommand + '"'
}
New-Item -ItemType Directory -Force -Path $DataDir | Out-Null
$log = Join-Path $DataDir 'watchdog.log'
$flag = Join-Path $DataDir 'stopped.flag'
$lock = Join-Path $DataDir 'watchdog.lock'

function Write-Log([string]$msg) {
  try {
    if ((Test-Path $log) -and ((Get-Item $log).Length -gt 2MB)) {
      Move-Item -Force $log ($log + '.1')
    }
    $line = '[' + (Get-Date -Format 'yyyy-MM-dd HH:mm:ss') + '] ' + $msg
    Add-Content -Path $log -Value $line -Encoding UTF8
  } catch {
    #
  }
}

function Test-Service {
  try {
    $r = Invoke-WebRequest -UseBasicParsing -Uri ("http://127.0.0.1:$Port/api/ping") -TimeoutSec 5
    return [bool]($r.StatusCode -eq 200)
  } catch {
    return $false
  }
}

function Test-Port {
  try {
    return [bool](Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction Stop)
  } catch {
    return $false
  }
}

function Stop-Requested {
  if (-not (Test-Path $flag)) { return $false }
  try {
    $age = (Get-Date) - (Get-Item $flag).LastWriteTime
    if ($age.TotalMinutes -lt $StoppedPauseMin) { return $true }
    Remove-Item -Force $flag
    Write-Log ("stopped.flag 已超过 " + $StoppedPauseMin + " 分钟，恢复检查")
    return $false
  } catch {
    return $false
  }
}

function Start-ServiceDetached {
  $r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $StartCommand }
  if ($r.ReturnValue -ne 0) {
    Write-Log ("拉起失败 return=" + $r.ReturnValue)
    return $false
  }
  Write-Log ("已拉起 pid=" + $r.ProcessId + " cmd=" + $StartCommand)
  return $true
}

# 单实例：锁文件里的 pid 还活着且命令行是本脚本，就退出。
if (Test-Path $lock) {
  try {
    $oldPid = [int](Get-Content $lock -ErrorAction Stop | Select-Object -First 1)
    $old = Get-CimInstance Win32_Process -Filter ("ProcessId=" + $oldPid) -ErrorAction SilentlyContinue
    if ($old -and $old.CommandLine -like '*watchdog.ps1*') {
      Write-Log ("已有看门狗 pid=" + $oldPid + "，退出")
      exit 0
    }
  } catch {
    #
  }
}
Set-Content -Path $lock -Value $PID -Encoding ASCII

$fail = 0
$startTimes = @()
$pausedUntil = $null
$lastBeat = Get-Date
$mutex = $null
$mutexHeld = $false
try {
  # 原子单实例：计划任务和手动启动同时发生时，锁文件有竞态，mutex 没有。
  try {
    $mutex = New-Object System.Threading.Mutex -ArgumentList $false, 'Local\DanmuRadarWatchdog'
    if (-not $mutex.WaitOne(0)) {
      Write-Log '已有看门狗实例（mutex），退出'
      exit 0
    }
    $mutexHeld = $true
  } catch {
    Write-Log ('mutex 不可用，退回锁文件：' + $_.Exception.Message)
  }
  Write-Log ("启动 watchdog port=" + $Port + " interval=" + $IntervalSec + "s start=" + $StartCommand)
  while ($true) {
    # 用户主动退出后的暂停：只在检测到时记一次，不按周期刷日志。
    if ($pausedUntil) {
      if (-not (Test-Path $flag)) {
        Write-Log 'stopped.flag 已被删除，提前恢复检查'
        $pausedUntil = $null
      } elseif ((Get-Date) -lt $pausedUntil) {
        Start-Sleep -Seconds 5
        continue
      } else {
        Remove-Item -Force $flag -ErrorAction SilentlyContinue
        Write-Log '暂停时间到，恢复检查'
        $pausedUntil = $null
      }
    }
    if (Test-Service) {
      if ($fail -ne 0) { Write-Log ("服务恢复，失败计数清零（原 " + $fail + "）") }
      if (((Get-Date) - $lastBeat).TotalMinutes -ge 10) {
        Write-Log ("heartbeat ok pid=" + $PID + " port=" + $Port)
        $lastBeat = Get-Date
      }
      $fail = 0
    } else {
      $fail++
      Write-Log ("ping 失败 " + $fail + " 次（port=" + $Port + " listen=" + (Test-Port) + "）")
      if ($fail -ge 2) {
        if (Test-Path $flag) {
          $pausedUntil = (Get-Date).AddMinutes($StoppedPauseMin)
          Write-Log ("stopped.flag 存在，暂停到 " + $pausedUntil.ToString('HH:mm:ss'))
          $fail = 0
        } else {
          $now = Get-Date
          $startTimes = @($startTimes | Where-Object { $_ -gt $now.AddHours(-1) })
          if ($startTimes.Count -ge $MaxStartsPerHour) {
            Write-Log ("一小时内已拉起 " + $startTimes.Count + " 次，停止重试，请人工处理")
            break
          }
          $startTimes += $now
          [void](Start-ServiceDetached)
          $ok = $false
          for ($i = 0; $i -lt 40; $i++) {
            Start-Sleep -Seconds 1
            if (Test-Service) { $ok = $true; break }
          }
          if ($ok) {
            Write-Log '服务已恢复'
            $fail = 0
          } else {
            Write-Log '拉起后 40 秒仍未应答'
          }
        }
      }
    }
    if ($Once) { break }
    Start-Sleep -Seconds $IntervalSec
  }
} finally {
  if ($mutexHeld) {
    try { $mutex.ReleaseMutex() } catch { }
  }
  if ($mutex) {
    try { $mutex.Dispose() } catch { }
  }
  Remove-Item -Force $lock -ErrorAction SilentlyContinue
}

