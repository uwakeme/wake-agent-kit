<#
  Desktop pet for @local/workspace-pet.
  Windows PowerShell 5.1 compatible. Source is pure ASCII on purpose:
  all localized strings come from strings.<lang>.json (read as UTF-8)
  and all glyphs are composed from code points.

  Lifecycle: spawned (hidden) by the Host plugin. Reads state.json from
  -StateDir, writes pet-alive.json as a liveness heartbeat, exits on a
  "bye" state, on long host silence, or on right-click (which also drops
  pet-exit-requested so the host stops respawning).
#>
param(
  [string]$StateDir = '',
  [ValidateSet('zh', 'en')][string]$Lang = 'zh',
  [switch]$ShowPanel
)

$ErrorActionPreference = 'Stop'

# boot trace: proves the process started and what arguments it received
function Trace($msg) {
  try {
    $line = '[' + (Get-Date -Format 'HH:mm:ss.fff') + '] pid=' + $PID + ' ' + $msg + [Environment]::NewLine
    [System.IO.File]::AppendAllText((Join-Path $PSScriptRoot 'pet-boot.log'), $line, [System.Text.Encoding]::UTF8)
  } catch { }
}
Trace ('boot StateDir="' + $StateDir + '" Lang=' + $Lang + ' ShowPanel=' + [bool]$ShowPanel)

if ([string]::IsNullOrEmpty($StateDir)) {
  $StateDir = Join-Path ([System.IO.Path]::GetTempPath()) 'dsh-workspace-pet'
}
$script:StateFile = Join-Path $StateDir 'state.json'
$script:AliveFile = Join-Path $StateDir 'pet-alive.json'
$script:ExitFile  = Join-Path $StateDir 'pet-exit-requested'
$script:ErrLog    = Join-Path $StateDir 'pet-error.log'

# --------------------------------------------------------------- singleton
# An abandoned mutex (previous pet force-killed) makes WaitOne THROW in
# .NET Framework; treat that as acquisition, never as a silent death.
$script:Mutex = $null
try { $script:Mutex = New-Object System.Threading.Mutex($false, 'Local\dsh-workspace-pet') } catch { Trace ('mutex-ctor-failed: ' + $_) }
if ($null -ne $script:Mutex) {
  $acquired = $false
  try { $acquired = $script:Mutex.WaitOne(0) }
  catch [System.Threading.AbandonedMutexException] { $acquired = $true; Trace 'mutex-abandoned-reacquired' }
  catch { $acquired = $true; Trace ('mutex-wait-error-acquiring-anyway: ' + $_) }
  if (-not $acquired) { Trace 'mutex-held-by-other-instance; exiting'; exit 0 }
}

try {
  Add-Type -AssemblyName PresentationFramework
  Add-Type -AssemblyName PresentationCore
  Add-Type -AssemblyName WindowsBase
  Add-Type -AssemblyName System.Xaml
  Trace 'asm-ok'

  # last-resort UI-thread guard: log and swallow so the pet survives glitches
  try {
    [System.Windows.Threading.Dispatcher]::CurrentDispatcher.Add_UnhandledException({
      param($s, $e)
      try { Trace ('dispatcher-unhandled: ' + $e.Exception); LogErr $e.Exception } catch { }
      try { $e.Handled = $true } catch { }
    })
  } catch { Trace ('dispatcher-hook-failed: ' + $_) }

  # ------------------------------------------------------------ helpers
  function NowMs { return [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() }
  function ToInt($v) { try { if ($null -eq $v) { return 0 }; return [int]$v } catch { return 0 } }
  # timestamps are unix milliseconds: they overflow [int]; always use [long]
  function ToLong($v) { try { if ($null -eq $v) { return [long]0 }; return [long]$v } catch { return [long]0 } }
  function TrimStr($s, $n) {
    $s = [string]$s
    if ($s.Length -le $n) { return $s }
    return $s.Substring(0, $n) + [string][char]0x2026
  }
  function LogErr($msg) {
    try {
      $line = '[' + (Get-Date -Format 'yyyy-MM-dd HH:mm:ss') + '] ' + ($msg | Out-String)
      [System.IO.File]::AppendAllText($script:ErrLog, $line, [System.Text.Encoding]::UTF8)
    } catch { }
  }

  # ------------------------------------------------------------ strings
  $strPath = Join-Path $PSScriptRoot ('strings.' + $Lang + '.json')
  if (-not (Test-Path $strPath)) { $strPath = Join-Path $PSScriptRoot 'strings.en.json' }
  $script:L = ([System.IO.File]::ReadAllText($strPath, [System.Text.Encoding]::UTF8)) | ConvertFrom-Json
  Trace 'strings-ok'

  $script:UiFont    = New-Object System.Windows.Media.FontFamily('Segoe UI, Microsoft YaHei UI')
  $script:EmojiFont = New-Object System.Windows.Media.FontFamily('Segoe UI Emoji')
  $script:BrushConv = New-Object System.Windows.Media.BrushConverter
  function Brush($hex) { return $script:BrushConv.ConvertFromString($hex) }

  $G = @{
    zzz    = [char]::ConvertFromUtf32(0x1F4A4)
    gear   = [string][char]::ConvertFromUtf32(0x2699) + [string][char]::ConvertFromUtf32(0xFE0F)
    alert  = [char]::ConvertFromUtf32(0x2757)
    cross  = [char]::ConvertFromUtf32(0x2715)
    folder = [char]::ConvertFromUtf32(0x1F4C1)
  }

  $script:StatusColor = @{ running = '#4ADE80'; idle = '#94A3B8'; error = '#F87171'; waiting = '#FBBF24' }
  function StatusText($s) {
    switch ($s) {
      'running' { return $script:L.running }
      'error'   { return $script:L.error }
      'waiting' { return $script:L.waiting }
      default   { return $script:L.idle }
    }
  }
  function RelTime($ms) {
    $ms = ToLong $ms
    if ($ms -le 0) { return '' }
    $d = (NowMs) - [double]$ms
    if ($d -lt 0) { $d = 0 }
    $m = [Math]::Floor($d / 60000)
    if ($m -lt 1) { return [string]$script:L.justNow }
    if ($m -lt 60) { return ($script:L.minutesAgoFmt -f $m) }
    $h = [Math]::Floor($m / 60)
    if ($h -lt 24) { return ($script:L.hoursAgoFmt -f $h) }
    return ($script:L.daysAgoFmt -f [Math]::Floor($h / 24))
  }

  # ------------------------------------------------------------ pet window
  $petXaml = @'
<Window xmlns="http://schemas.microsoft.com/winfx/2006/xaml/presentation"
        xmlns:x="http://schemas.microsoft.com/winfx/2006/xaml"
        Title="WorkspacePet"
        WindowStyle="None" AllowsTransparency="True" Background="Transparent"
        Topmost="True" ShowInTaskbar="False" ResizeMode="NoResize"
        SizeToContent="WidthAndHeight" WindowStartupLocation="Manual">
  <Canvas x:Name="rootCanvas" Width="140" Height="152" Background="Transparent">
    <TextBlock x:Name="fxZzz" Canvas.Left="98" Canvas.Top="12" FontSize="20" Foreground="#B8C4FF" Text="" Visibility="Collapsed"/>
    <TextBlock x:Name="fxGear" Canvas.Left="96" Canvas.Top="8" FontSize="24" Foreground="#FFD166" Text="" Visibility="Collapsed" RenderTransformOrigin="0.5,0.5">
      <TextBlock.RenderTransform><RotateTransform x:Name="gearRotate" Angle="0"/></TextBlock.RenderTransform>
    </TextBlock>
    <TextBlock x:Name="fxAlert" Canvas.Left="100" Canvas.Top="6" FontSize="22" Text="" Visibility="Collapsed"/>
    <TextBlock x:Name="fxQ" Canvas.Left="102" Canvas.Top="4" FontSize="26" FontWeight="Bold" Foreground="#E5E7EB" Text="?" Visibility="Collapsed"/>
    <Polygon x:Name="earL" Points="36,54 26,26 55,41" Fill="#6675E8" Stroke="#33409B" StrokeThickness="2"/>
    <Polygon x:Name="earR" Points="104,54 114,26 85,41" Fill="#6675E8" Stroke="#33409B" StrokeThickness="2"/>
    <Ellipse x:Name="body" Canvas.Left="22" Canvas.Top="40" Width="96" Height="92" Fill="#7C8CF9" Stroke="#33409B" StrokeThickness="2.5" RenderTransformOrigin="0.5,1">
      <Ellipse.RenderTransform><ScaleTransform x:Name="bodyScale" ScaleX="1" ScaleY="1"/></Ellipse.RenderTransform>
    </Ellipse>
    <Ellipse x:Name="belly" Canvas.Left="46" Canvas.Top="86" Width="48" Height="38" Fill="#A9B4FF" Opacity="0.85"/>
    <Ellipse x:Name="blushL" Canvas.Left="32" Canvas.Top="86" Width="12" Height="7" Fill="#FF9EA8" Opacity="0.55"/>
    <Ellipse x:Name="blushR" Canvas.Left="96" Canvas.Top="86" Width="12" Height="7" Fill="#FF9EA8" Opacity="0.55"/>
    <Ellipse x:Name="eyeL" Canvas.Left="46" Canvas.Top="66" Width="11" Height="13" Fill="#20242B"/>
    <Ellipse x:Name="eyeR" Canvas.Left="83" Canvas.Top="66" Width="11" Height="13" Fill="#20242B"/>
    <Path x:Name="eyeLc" Canvas.Left="45" Canvas.Top="70" Data="M0,5 Q6.5,-2 13,5" Stroke="#20242B" StrokeThickness="2.5" Visibility="Collapsed"/>
    <Path x:Name="eyeRc" Canvas.Left="82" Canvas.Top="70" Data="M0,5 Q6.5,-2 13,5" Stroke="#20242B" StrokeThickness="2.5" Visibility="Collapsed"/>
    <TextBlock x:Name="eyeLx" Canvas.Left="42" Canvas.Top="61" FontSize="15" FontWeight="Bold" Foreground="#20242B" Text="" Visibility="Collapsed"/>
    <TextBlock x:Name="eyeRx" Canvas.Left="80" Canvas.Top="61" FontSize="15" FontWeight="Bold" Foreground="#20242B" Text="" Visibility="Collapsed"/>
    <Path x:Name="mouth" Canvas.Left="62" Canvas.Top="88" Data="M0,0 Q4,5 8,0 Q12,5 16,0" Stroke="#20242B" StrokeThickness="2"/>
    <Border x:Name="badge" Canvas.Left="102" Canvas.Top="36" Width="26" Height="26" CornerRadius="13" Background="#4ADE80" BorderBrush="#20242B" BorderThickness="1.5" Visibility="Collapsed">
      <TextBlock x:Name="badgeText" HorizontalAlignment="Center" VerticalAlignment="Center" FontSize="13" FontWeight="Bold" Foreground="#10131A" Text="0"/>
    </Border>
  </Canvas>
</Window>
'@

  $panelXaml = @'
<Window xmlns="http://schemas.microsoft.com/winfx/2006/xaml/presentation"
        xmlns:x="http://schemas.microsoft.com/winfx/2006/xaml"
        Title="WorkspacePetPanel"
        Width="340" SizeToContent="Height"
        WindowStyle="None" AllowsTransparency="True" Background="Transparent"
        Topmost="True" ShowInTaskbar="False" ResizeMode="NoResize"
        WindowStartupLocation="Manual">
  <Border CornerRadius="12" Background="#F2202331" BorderBrush="#557286D8" BorderThickness="1" Padding="14,12,14,10">
    <StackPanel>
      <DockPanel LastChildFill="False" Margin="0,0,0,6">
        <TextBlock x:Name="panelTitle" DockPanel.Dock="Left" FontSize="15" FontWeight="SemiBold" Foreground="#E8EBFF"/>
        <Button x:Name="btnClose" DockPanel.Dock="Right" Width="24" Height="24" Background="Transparent" BorderThickness="0" Foreground="#9AA3C7" FontSize="13" Cursor="Hand" Content=""/>
      </DockPanel>
      <TextBlock x:Name="summaryText" FontSize="12" Foreground="#9AA3C7" Margin="0,0,0,8"/>
      <ScrollViewer MaxHeight="360" VerticalScrollBarVisibility="Auto">
        <StackPanel x:Name="wsList"/>
      </ScrollViewer>
      <TextBlock x:Name="hintText" FontSize="10.5" Foreground="#5B6488" Margin="0,8,0,0" TextWrapping="Wrap"/>
    </StackPanel>
  </Border>
</Window>
'@

  $script:Win   = [System.Windows.Markup.XamlReader]::Parse($petXaml)
  $script:Panel = [System.Windows.Markup.XamlReader]::Parse($panelXaml)
  Trace 'xaml-ok'

  function FX($n) { return $script:Win.FindName($n) }
  function PX($n) { return $script:Panel.FindName($n) }

  $script:El = @{
    canvas = (FX 'rootCanvas'); body = (FX 'body'); bodyScale = (FX 'bodyScale')
    earL = (FX 'earL'); earR = (FX 'earR'); belly = (FX 'belly')
    eyeL = (FX 'eyeL'); eyeR = (FX 'eyeR'); eyeLc = (FX 'eyeLc'); eyeRc = (FX 'eyeRc')
    eyeLx = (FX 'eyeLx'); eyeRx = (FX 'eyeRx'); mouth = (FX 'mouth')
    fxZzz = (FX 'fxZzz'); fxGear = (FX 'fxGear'); gearRotate = (FX 'gearRotate')
    fxAlert = (FX 'fxAlert'); fxQ = (FX 'fxQ'); badge = (FX 'badge'); badgeText = (FX 'badgeText')
    panelTitle = (PX 'panelTitle'); summaryText = (PX 'summaryText')
    wsList = (PX 'wsList'); hintText = (PX 'hintText'); btnClose = (PX 'btnClose')
  }

  # glyphs + fonts
  $script:El.fxZzz.Text   = $G.zzz
  $script:El.fxGear.Text  = $G.gear
  $script:El.fxAlert.Text = $G.alert
  $script:El.eyeLx.Text   = $G.cross
  $script:El.eyeRx.Text   = $G.cross
  $script:El.btnClose.Content = $G.cross
  foreach ($k in @('fxZzz', 'fxGear', 'fxAlert')) { $script:El[$k].FontFamily = $script:EmojiFont }
  $script:El.panelTitle.Text = [string]$script:L.panelTitle
  $script:El.hintText.Text   = [string]$script:L.exitHint

  # initial position: bottom-right of the work area
  $wa = [System.Windows.SystemParameters]::WorkArea
  $script:Win.Left = $wa.Right - 170
  $script:Win.Top  = $wa.Bottom - 185

  $script:Mode = 'starting'
  $script:LastMode = ''
  $script:State = $null
  $script:RawState = $null
  $script:LastGoodTs = 0
  $script:PanelVisible = $false
  $script:T = 0
  $script:BlinkLeft = 0
  $script:AppliedSig = ''
  $script:DragInfo = $null
  $script:BodyBrushNormal = Brush '#7C8CF9'
  $script:BodyBrushGray   = Brush '#8A93A5'
  $script:EarBrushNormal  = Brush '#6675E8'
  $script:EarBrushGray    = Brush '#767E8F'

  $script:App = New-Object System.Windows.Application

  function Shutdown-Pet {
    try { $script:App.Shutdown() } catch { }
    try { $script:Win.Close() } catch { }
  }
  function Request-Exit {
    try { [System.IO.File]::WriteAllText($script:ExitFile, '1') } catch { }
    Shutdown-Pet
  }

  function Write-Alive {
    try {
      $json = '{"pid":' + $PID + ',"ts":' + (NowMs) + '}'
      [System.IO.File]::WriteAllText($script:AliveFile, $json, [System.Text.Encoding]::UTF8)
    } catch { LogErr ('alive: ' + $_) }
  }

  # ------------------------------------------------------------ visuals
  function Set-Visible($el, $vis) {
    $el.Visibility = $(if ($vis) { [System.Windows.Visibility]::Visible } else { [System.Windows.Visibility]::Collapsed })
  }

  function Apply-Visuals {
    $st = $script:State
    $busyN = 0; $errN = 0; $waitN = 0; $idleN = 0
    if ($null -ne $st -and $null -ne $st.summary) {
      $busyN = ToInt $st.summary.busy; $errN = ToInt $st.summary.error
      $waitN = ToInt $st.summary.waiting; $idleN = ToInt $st.summary.idle
    }
    $sig = $script:Mode + '|' + $busyN + '|' + $errN + '|' + $waitN + '|' + $idleN
    if ($sig -eq $script:AppliedSig) { return }
    $script:AppliedSig = $sig

    $e = $script:El
    $gray = ($script:Mode -eq 'offline' -or $script:Mode -eq 'starting')
    $e.body.Fill = $(if ($gray) { $script:BodyBrushGray } else { $script:BodyBrushNormal })
    $e.earL.Fill = $(if ($gray) { $script:EarBrushGray } else { $script:EarBrushNormal })
    $e.earR.Fill = $e.earL.Fill
    $e.badge.Opacity = 1.0

    Set-Visible $e.fxZzz   ($script:Mode -eq 'idle')
    Set-Visible $e.fxGear  ($script:Mode -eq 'busy')
    Set-Visible $e.fxAlert ($script:Mode -eq 'error' -or $script:Mode -eq 'waiting')
    Set-Visible $e.fxQ     ($gray)
    if ($gray) { $e.fxQ.Text = $(if ($script:Mode -eq 'offline') { '!' } else { '?' }) }

    $sleeping = ($script:Mode -eq 'idle' -or $gray)
    $errored  = ($script:Mode -eq 'error')
    Set-Visible $e.eyeLc  $sleeping
    Set-Visible $e.eyeRc  $sleeping
    Set-Visible $e.eyeLx  $errored
    Set-Visible $e.eyeRx  $errored
    Set-Visible $e.eyeL   (-not ($sleeping -or $errored))
    Set-Visible $e.eyeR   (-not ($sleeping -or $errored))
    Set-Visible $e.mouth  (-not $errored)

    if ($script:Mode -eq 'busy' -and $busyN -gt 0) {
      Set-Visible $e.badge $true
      $e.badge.Background = Brush $script:StatusColor['running']
      $e.badgeText.Text = [string]$busyN
    } elseif ($script:Mode -eq 'waiting' -and $waitN -gt 0) {
      Set-Visible $e.badge $true
      $e.badge.Background = Brush $script:StatusColor['waiting']
      $e.badgeText.Text = [string]$waitN
    } elseif ($script:Mode -eq 'error' -and $errN -gt 0) {
      Set-Visible $e.badge $true
      $e.badge.Background = Brush $script:StatusColor['error']
      $e.badgeText.Text = [string]$errN
    } else {
      Set-Visible $e.badge $false
    }
  }

  function Compute-Mode($st, $age) {
    if ($null -eq $st) { return 'starting' }
    if ([string]$st.type -eq 'bye') { return 'bye' }
    if ($age -gt 20000) { return 'offline' }
    if ($null -ne $st.summary) {
      if ((ToInt $st.summary.error) -gt 0) { return 'error' }
      if ((ToInt $st.summary.busy) -gt 0) { return 'busy' }
      if ((ToInt $st.summary.waiting) -gt 0) { return 'waiting' }
    }
    return 'idle'
  }

  function Poll-State {
    $raw = $null
    try { $raw = [System.IO.File]::ReadAllText($script:StateFile, [System.Text.Encoding]::UTF8) } catch { $raw = $null }
    if ($null -eq $raw) {
      if ($script:LastGoodTs -gt 0 -and ((NowMs) - $script:LastGoodTs) -gt 90000) { Shutdown-Pet; return }
      if ($null -eq $script:State) { $script:Mode = 'starting'; Apply-Visuals }
      return
    }
    if ($raw -ne $script:RawState) {
      $script:RawState = $raw
      try { $obj = $raw | ConvertFrom-Json } catch { $obj = $null }
      if ($null -ne $obj) {
        if ([string]$obj.type -eq 'bye') { Shutdown-Pet; return }
        $script:State = $obj
        $pTs = ToLong $obj.ts
        if (((NowMs) - $pTs) -le 90000) { $script:LastGoodTs = NowMs }
      }
    }
    $st = $script:State
    if ($null -eq $st) { $script:Mode = 'starting'; Apply-Visuals; return }
    $age = (NowMs) - [double](ToLong $st.ts)
    if ($age -lt 0) { $age = 0 }
    if ($age -gt 90000) {
      # host silence after a good contact means the host is gone: retire.
      # stale-at-boot (manual launch) just shows the offline posture.
      if ($script:LastGoodTs -gt 0) { Shutdown-Pet; return }
      $script:Mode = 'offline'
      Apply-Visuals
      return
    }
    $script:Mode = Compute-Mode $st $age
    if ($script:Mode -ne $script:LastMode) {
      Trace ('mode=' + $script:Mode + ' age=' + [int]$age + ' ts=' + $st.ts)
      $script:LastMode = $script:Mode
    }
    Apply-Visuals
    if ($script:PanelVisible -and $script:PanelDirty) { Render-Panel; $script:PanelDirty = $false }
  }
  $script:PanelDirty = $true

  # ------------------------------------------------------------ panel
  function New-TB($text, $size, $color, $bold) {
    $tb = New-Object System.Windows.Controls.TextBlock
    $tb.Text = [string]$text
    $tb.FontSize = $size
    $tb.Foreground = Brush $color
    $tb.FontFamily = $script:UiFont
    if ($bold) { $tb.FontWeight = [System.Windows.FontWeights]::SemiBold }
    return $tb
  }
  function New-Row {
    $sp = New-Object System.Windows.Controls.StackPanel
    $sp.Orientation = [System.Windows.Controls.Orientation]::Horizontal
    $sp.Margin = New-Object System.Windows.Thickness(0, 2, 0, 2)
    return $sp
  }
  function New-Dot($color) {
    $el = New-Object System.Windows.Shapes.Ellipse
    $el.Width = 8; $el.Height = 8
    $el.Fill = Brush $color
    $el.VerticalAlignment = [System.Windows.VerticalAlignment]::Center
    $el.Margin = New-Object System.Windows.Thickness(0, 0, 7, 0)
    return $el
  }

  function Render-Panel {
    $list = $script:El.wsList
    $list.Children.Clear()
    $st = $script:State

    $busyN = 0; $errN = 0; $idleN = 0; $waitN = 0
    if ($null -ne $st -and $null -ne $st.summary) {
      $busyN = ToInt $st.summary.busy; $errN = ToInt $st.summary.error
      $idleN = ToInt $st.summary.idle; $waitN = ToInt $st.summary.waiting
    }
    $sumText = ($script:L.summaryFmt -f $busyN, $idleN, $errN)
    if ($waitN -gt 0) { $sumText = $sumText + ' ' + [string][char]0xB7 + ' ' + $waitN + ' ' + [string]$script:L.waiting }
    if ($script:Mode -eq 'offline') { $sumText = [string]$script:L.offline }
    elseif ($script:Mode -eq 'starting') { $sumText = [string]$script:L.starting }
    $script:El.summaryText.Text = $sumText

    if ($null -eq $st -or $null -eq $st.workspaces) { return }
    $wsAll = @($st.workspaces)
    # only workspaces with at least one non-idle session earn screen space
    $wsAll = @($wsAll | Where-Object {
      $hasActive = $false
      foreach ($s in @($_.sessions)) {
        if ([string]$s.status -ne 'idle') { $hasActive = $true; break }
      }
      $hasActive
    })
    if ($wsAll.Count -eq 0) {
      $list.Children.Add((New-TB $script:L.allIdle 11.5 '#5B6488' $false)) | Out-Null
      return
    }
    foreach ($w in $wsAll) {
      $block = New-Object System.Windows.Controls.StackPanel
      $block.Margin = New-Object System.Windows.Thickness(0, 0, 0, 10)

      $title = [string]$w.title
      if ([string]::IsNullOrEmpty($title)) { $title = $(if ([string]$w.id -eq '__unassigned') { [string]$script:L.unassigned } else { [string]$w.id }) }

      $head = New-Row
      $fg = New-TB ($G.folder + ' ') 12 '#9AA3C7' $false
      $fg.FontFamily = $script:EmojiFont
      $head.Children.Add($fg) | Out-Null
      $head.Children.Add((New-TB (TrimStr $title 30) 13 '#E8EBFF' $true)) | Out-Null
      $sessions = @($w.sessions)
      $head.Children.Add((New-TB ('  ' + $sessions.Count + ' ' + [string]$script:L.sessionsSuffix) 10.5 '#5B6488' $false)) | Out-Null
      $block.Children.Add($head) | Out-Null

      if (-not [string]::IsNullOrEmpty([string]$w.path)) {
        $block.Children.Add((New-TB (TrimStr $w.path 52) 10 '#5B6488' $false)) | Out-Null
      }

      if ($sessions.Count -eq 0) {
        $block.Children.Add((New-TB $script:L.noSessions 11 '#5B6488' $false)) | Out-Null
      } else {
        $shown = 0
        foreach ($s in $sessions) {
          if ($shown -ge 12) {
            $block.Children.Add((New-TB ('+' + ($sessions.Count - 12)) 10.5 '#5B6488' $false)) | Out-Null
            break
          }
          $shown++
          $status = [string]$s.status
          $color = $script:StatusColor[$status]
          if (-not $color) { $color = '#94A3B8' }
          $row = New-Row
          $row.Children.Add((New-Dot $color)) | Out-Null
          $sTitle = [string]$s.title
          if ([string]::IsNullOrEmpty($sTitle)) { $sTitle = (TrimStr ([string]$s.id) 12) }
          $row.Children.Add((New-TB (TrimStr $sTitle 26) 11.5 '#C7CDEA' $false)) | Out-Null
          $stt = New-TB ('  ' + (StatusText $status)) 10.5 $color $false
          $row.Children.Add($stt) | Out-Null
          $rt = RelTime $s.updatedAt
          if ($rt) { $row.Children.Add((New-TB ('  ' + $rt) 10 '#5B6488' $false)) | Out-Null }
          if (-not [string]::IsNullOrEmpty([string]$s.detail)) { $row.ToolTip = [string]$s.detail }
          $block.Children.Add($row) | Out-Null
        }
      }
      $list.Children.Add($block) | Out-Null
    }
  }

  function Position-Panel {
    $wa = [System.Windows.SystemParameters]::WorkArea
    $script:Panel.UpdateLayout()
    $pw = $script:Panel.ActualWidth; if ($pw -le 0) { $pw = 340 }
    $ph = $script:Panel.ActualHeight; if ($ph -le 0) { $ph = 200 }
    $left = $script:Win.Left + $script:Win.ActualWidth - $pw
    if ($left -lt ($wa.Left + 8)) { $left = $wa.Left + 8 }
    if (($left + $pw) -gt ($wa.Right - 8)) { $left = $wa.Right - 8 - $pw }
    $top = $script:Win.Top - $ph - 10
    if ($top -lt ($wa.Top + 8)) { $top = $script:Win.Top + $script:Win.ActualHeight + 10 }
    if (($top + $ph) -gt ($wa.Bottom - 8)) { $top = $wa.Bottom - 8 - $ph }
    $script:Panel.Left = $left
    $script:Panel.Top = $top
  }

  function Toggle-Panel {
    if ($script:PanelVisible) {
      $script:Panel.Hide()
      $script:PanelVisible = $false
    } else {
      Render-Panel
      $script:PanelDirty = $false
      if ($null -eq $script:Panel.Owner) { $script:Panel.Owner = $script:Win }
      $script:Panel.Show()
      $script:PanelVisible = $true
      Position-Panel
    }
  }

  # ------------------------------------------------------------ input
  # DragMove() owns capture and the move loop; a click is detected as a
  # press-release that did not move the window.
  $script:El.canvas.Add_MouseLeftButtonDown({
    try {
      $l0 = $script:Win.Left
      $t0 = $script:Win.Top
      $dragged = $true
      try { $script:Win.DragMove(); } catch { $dragged = $false }
      if ($dragged) {
        $dragged = ([Math]::Abs($script:Win.Left - $l0) -gt 3) -or ([Math]::Abs($script:Win.Top - $t0) -gt 3)
        if ($script:PanelVisible) { Position-Panel }
      }
      if (-not $dragged) { Toggle-Panel }
    } catch { Trace ('click-failed: ' + ($_ | Out-String)); LogErr $_ }
  })
  $script:El.canvas.Add_MouseRightButtonUp({ try { Request-Exit } catch { Trace ('exit-failed: ' + ($_ | Out-String)); LogErr $_ } })
  $script:El.btnClose.Add_Click({ try { $script:Panel.Hide(); $script:PanelVisible = $false } catch { LogErr $_ } })

  # ------------------------------------------------------------ animation
  function Anim-Tick {
    $script:T++
    $t = $script:T
    $e = $script:El

    # breathing
    $amp = 0.02
    if ($script:Mode -eq 'idle' -or $script:Mode -eq 'starting' -or $script:Mode -eq 'offline') { $amp = 0.045 }
    $e.bodyScale.ScaleY = 1 + $amp * [Math]::Sin($t * 0.45)
    $e.bodyScale.ScaleX = 1 + ($amp * 0.5) * [Math]::Sin($t * 0.45 + 1.57)

    # sleeping zzz float
    if ($e.fxZzz.Visibility -eq [System.Windows.Visibility]::Visible) {
      $k = $t % 10
      $e.fxZzz.Opacity = 1.0 - ($k / 10.0)
      [System.Windows.Controls.Canvas]::SetTop($e.fxZzz, 14 - ($k * 1.6))
    }

    # gear rotation
    if ($e.fxGear.Visibility -eq [System.Windows.Visibility]::Visible) {
      $e.gearRotate.Angle = ($t * 6) % 360
    }

    # alert bob
    if ($e.fxAlert.Visibility -eq [System.Windows.Visibility]::Visible) {
      [System.Windows.Controls.Canvas]::SetTop($e.fxAlert, 6 + 3 * [Math]::Sin($t * 0.7))
      if ($script:Mode -eq 'error') { $e.badge.Opacity = 0.65 + 0.35 * [Math]::Abs([Math]::Sin($t * 0.5)) }
    }

    # blink while awake
    $awake = ($script:Mode -eq 'busy' -or $script:Mode -eq 'waiting')
    if ($awake) {
      if ($script:BlinkLeft -gt 0) {
        $script:BlinkLeft--
        Set-Visible $e.eyeL $false; Set-Visible $e.eyeR $false
        Set-Visible $e.eyeLc $true; Set-Visible $e.eyeRc $true
      } else {
        Set-Visible $e.eyeLc $false; Set-Visible $e.eyeRc $false
        Set-Visible $e.eyeL $true; Set-Visible $e.eyeR $true
        if ((Get-Random -Minimum 0 -Maximum 100) -lt 4) { $script:BlinkLeft = 1 }
      }
    }

    # refresh relative times in an open panel every ~15s
    if ($script:PanelVisible -and ($t % 60) -eq 0) { Render-Panel }
  }

  # mark panel dirty whenever poll saw new raw state
  $origPoll = ${function:Poll-State}
  function Poll-State {
    $before = $script:RawState
    & $origPoll
    if ($script:RawState -ne $before) { $script:PanelDirty = $true }
    if ($script:PanelVisible -and $script:PanelDirty) { Render-Panel; $script:PanelDirty = $false }
  }

  # ------------------------------------------------------------ timers
  $animTimer = New-Object System.Windows.Threading.DispatcherTimer
  $animTimer.Interval = [TimeSpan]::FromMilliseconds(250)
  $animTimer.Add_Tick({ try { Anim-Tick } catch { LogErr ('anim: ' + $_) } })

  $pollTimer = New-Object System.Windows.Threading.DispatcherTimer
  $pollTimer.Interval = [TimeSpan]::FromMilliseconds(1000)
  $pollTimer.Add_Tick({ try { Poll-State } catch { LogErr ('poll: ' + $_) } })

  $aliveTimer = New-Object System.Windows.Threading.DispatcherTimer
  $aliveTimer.Interval = [TimeSpan]::FromMilliseconds(4000)
  $aliveTimer.Add_Tick({ Write-Alive })

  if ($ShowPanel) {
    $script:OnceTimer = New-Object System.Windows.Threading.DispatcherTimer
    $script:OnceTimer.Interval = [TimeSpan]::FromMilliseconds(1500)
    $script:OnceTimer.Add_Tick({
      try { $script:OnceTimer.Stop() } catch { }
      try { if (-not $script:PanelVisible) { Toggle-Panel } } catch { Trace ('panel-toggle-failed: ' + ($_ | Out-String)); LogErr $_ }
    })
    $script:OnceTimer.Start()
  }

  Write-Alive
  Poll-State
  Apply-Visuals
  $animTimer.Start()
  $pollTimer.Start()
  $aliveTimer.Start()
  Trace 'pre-run'

  # ShowDialog pumps its own dispatcher loop and blocks until the window
  # closes; more robust than Application.Run in constrained hosts.
  $script:Win.ShowDialog() | Out-Null
  Trace 'dialog-returned'
}
catch {
  Trace ('caught: ' + ($_ | Out-String))
  LogErr $_
}
finally {
  try { [System.IO.File]::Delete($script:AliveFile) } catch { }
  try { $script:Mutex.ReleaseMutex() } catch { }
  try { $script:Mutex.Dispose() } catch { }
}
