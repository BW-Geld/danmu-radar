param(
  [int]$Port = 7788,
  [string]$Url = "http://127.0.0.1:7788/"
)

# 弹幕雷达 · 托盘图标
# 由 server/index.js 在「缩到托盘」时拉起；服务退出后自己消失。
# 只用 Windows 自带的 WinForms，不装任何依赖。
# 注意：本文件必须存为 UTF-8 带 BOM，否则 Windows PowerShell 5.1 会按 ANSI 读，中文和引号全部报废。

$ErrorActionPreference = 'Stop'

$dataDir = Join-Path $PSScriptRoot '..\data'
$pidFile = Join-Path $dataDir 'tray.pid'
$errFile = Join-Path $dataDir 'tray-error.log'

$script:probeFails = 0
function Write-TrayLog([string]$msg) {
  try {
    if (Test-Path -LiteralPath $errFile) {
      $fi = Get-Item -LiteralPath $errFile -ErrorAction SilentlyContinue
      if ($fi -and $fi.Length -gt 262144) {
        Move-Item -LiteralPath $errFile -Destination ($errFile + '.old') -Force -ErrorAction SilentlyContinue
      }
    }
    ("{0} {1}" -f (Get-Date -Format o), $msg) | Out-File -LiteralPath $errFile -Encoding UTF8 -Append
  } catch { }
}
try { Write-TrayLog ("start pid=$PID port=$Port") } catch { }

# 只允许一个托盘图标：已经有活着的托盘进程就直接退出。
# 服务端那边有 10 秒冷却，但旧进程残留、或两个实例同时起时，还需要这层兜底。
try {
  if (Test-Path $pidFile) {
    $old = 0
    [void][int]::TryParse((Get-Content -Path $pidFile -TotalCount 1 -ErrorAction SilentlyContinue), [ref]$old)
    # 只看「PID 活着」不可靠：旧 pid 文件可能指向一个被系统回收后复用的进程，
    # 新托盘一启动就以为「已有实例」并 exit 0，服务端于是看到 code=0 反复重启。
    # 必须确认那个 PID 真的是本项目的 tray.ps1。
    if ($old -and $old -ne $PID) {
      $oldProc = Get-CimInstance Win32_Process -Filter "ProcessId=$old" -ErrorAction SilentlyContinue
      $isTray = $oldProc -and $oldProc.CommandLine -and ($oldProc.CommandLine -like '*tray.ps1*')
      if ($isTray) { Write-TrayLog "another tray pid=$old alive, exit"; exit 0 }
      Write-TrayLog "stale pid file pid=$old (not a tray), take over"
    }
  }
} catch { }

try {
  Set-Content -Path $pidFile -Value $PID -Encoding ASCII
} catch { }

$icon = $null
try {
  Add-Type -AssemblyName System.Windows.Forms
  Add-Type -AssemblyName System.Drawing

  $form = New-Object System.Windows.Forms.Form
  $form.Text = '弹幕雷达'
  $form.ShowInTaskbar = $false
  $form.WindowState = 'Minimized'
  $form.FormBorderStyle = 'None'
  $form.Opacity = 0
  $form.Size = New-Object System.Drawing.Size(1, 1)
  $form.StartPosition = 'Manual'
  $form.Location = New-Object System.Drawing.Point(-2000, -2000)

  $icon = New-Object System.Windows.Forms.NotifyIcon
  # 自己画一个 32x32 的青绿圆点图标，比系统默认那个「白色小窗口」好认
  $bmp = New-Object System.Drawing.Bitmap 32, 32
  $gr = [System.Drawing.Graphics]::FromImage($bmp)
  $gr.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
  $gr.Clear([System.Drawing.Color]::Transparent)
  $brush = New-Object System.Drawing.SolidBrush ([System.Drawing.ColorTranslator]::FromHtml('#4de0b0'))
  $gr.FillEllipse($brush, 2, 2, 28, 28)
  $font = New-Object System.Drawing.Font 'Microsoft YaHei', 15, ([System.Drawing.FontStyle]::Bold)
  $gr.DrawString('弹', $font, ([System.Drawing.Brushes]::Black), 4, 3)
  $gr.Dispose()
  $icon.Icon = [System.Drawing.Icon]::FromHandle($bmp.GetHicon())
  $icon.Text = '弹幕雷达 · 正在采集'
  $icon.Visible = $true

  $menu = New-Object System.Windows.Forms.ContextMenuStrip
  $open = $menu.Items.Add('打开界面')
  $quit = $menu.Items.Add('停止采集并退出')

  # 优先让服务把已有窗口提到前台；服务里那段逻辑是「有窗口就激活、没有才新开」。
  # 这里必须异步：WinForms 的事件处理跑在 UI 线程上，同步 HTTP 会把菜单/图标卡住，
  # 服务端一旦超过 8 秒，用户看到的就是「点了没反应」。
  $script:uiJob = $null
  $showUI = {
    if ($script:uiJob -and $script:uiJob.State -eq 'Running') { return }
    if ($script:uiJob) { Remove-Job -Job $script:uiJob -Force -ErrorAction SilentlyContinue }
    $script:uiJob = Start-Job -ScriptBlock {
      param($Port, $Url, $Log)
      try {
        Invoke-RestMethod -Uri "http://127.0.0.1:$Port/api/ui/activate" -Method Post -ContentType 'application/json' -Body '{}' -TimeoutSec 15 | Out-Null
      } catch {
        try {
          ("{0} activate failed: {1}" -f (Get-Date -Format o), $_.Exception.Message) |
            Out-File -LiteralPath $Log -Encoding UTF8 -Append
        } catch { }
        try { Start-Process $Url } catch { }
      }
    } -ArgumentList $Port, $Url, $errFile
  }

  $open.add_Click($showUI)

  $quit.add_Click({
    try {
      $body = '{"confirm":true}'
      Invoke-RestMethod -Uri "http://127.0.0.1:$Port/api/shutdown" -Method Post -ContentType 'application/json' -Body $body -TimeoutSec 5 | Out-Null
    } catch { }
    $icon.Visible = $false
    $form.Close()
  })

  $icon.ContextMenuStrip = $menu
  # 双击图标 = 同一个动作：有窗口就提到前台，没有才开
  $icon.add_DoubleClick($showUI)
  # 左键单击也直接打开/聚焦；双击仍保留，job 运行中会去重
  $icon.add_Click($showUI)

  # 服务没了就自己退（每 5 秒探一次）
  $timer = New-Object System.Windows.Forms.Timer
  $timer.Interval = 5000
  $timer.add_Tick({
    try {
      Invoke-RestMethod -Uri "http://127.0.0.1:$Port/api/stats" -TimeoutSec 3 | Out-Null
      if ($script:probeFails -gt 0) {
        Write-TrayLog ("probe recovered after {0} failure(s)" -f $script:probeFails)
      }
      $script:probeFails = 0
    } catch {
      $script:probeFails++
      Write-TrayLog ("probe fail #{0}: {1}: {2}" -f $script:probeFails, $_.Exception.GetType().Name, $_.Exception.Message)
      if ($script:probeFails -ge 3) {
        Write-TrayLog 'probe failed 3 times, exiting'
        $icon.Visible = $false
        $form.Close()
      }
    }
  })
  $timer.Start()

  $icon.ShowBalloonTip(3000, '弹幕雷达', '已缩到托盘，采集继续。双击图标回到界面。', [System.Windows.Forms.ToolTipIcon]::None)

  [System.Windows.Forms.Application]::Run($form)
} catch {
  try {
    Write-TrayLog ("fatal: {0}: {1}" -f $_.Exception.GetType().Name, $_.Exception.Message)
  } catch { }
} finally {
  try { if ($icon) { $icon.Visible = $false; $icon.Dispose() } } catch { }
  try { Remove-Item $pidFile -Force -ErrorAction SilentlyContinue } catch { }
}
