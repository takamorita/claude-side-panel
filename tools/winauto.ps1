# Desktop automation for manual checks of the extension in a real VS Code window.
# Coordinates are physical screen pixels (the process is per-monitor DPI aware); monitors left of the primary have negative X.
#
#   winauto.ps1 windows [-Match text]                    list visible top-level windows
#   winauto.ps1 focus -Match text                        bring a window to the front
#   winauto.ps1 shot -Out file.png [-Match text | -Rect x,y,w,h] [-Scale 0.5]
#                                                        capture; prints how image pixels map back to screen pixels
#   winauto.ps1 click -X 100 -Y 200 [-Button right] [-Double]
#   winauto.ps1 move -X 100 -Y 200
#   winauto.ps1 drag -X 100 -Y 200 -ToX 900 -ToY 400 [-Steps 25]
#   winauto.ps1 keys -Text '^+p'                         SendKeys syntax (^ Ctrl, + Shift, % Alt, {ENTER})
#   winauto.ps1 type -Text 'plain text'                  literal keystrokes (goes through the IME)
#   winauto.ps1 paste -Text 'any text'                   paste through the clipboard, then restore it
#   winauto.ps1 wait -Ms 500
param(
  [Parameter(Position = 0, Mandatory = $true)]
  [ValidateSet('windows', 'focus', 'shot', 'click', 'move', 'drag', 'keys', 'type', 'paste', 'wait')]
  [string]$Command,
  [string]$Match,
  [string]$Out,
  [int[]]$Rect,
  [double]$Scale = 1,
  [int]$X, [int]$Y, [int]$ToX, [int]$ToY,
  [int]$Steps = 25,
  [ValidateSet('left', 'right')] [string]$Button = 'left',
  [switch]$Double,
  [string]$Text,
  [int]$Ms = 500
)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8

Add-Type -AssemblyName System.Windows.Forms, System.Drawing
if (-not ('WinAuto' -as [type])) {
  Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
public static class WinAuto {
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr v);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc p, IntPtr l);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("dwmapi.dll")] public static extern int DwmGetWindowAttribute(IntPtr h, int a, out RECT r, int size);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int c);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr h, IntPtr hdc, uint f);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint f, uint dx, uint dy, uint d, UIntPtr e);
  [DllImport("user32.dll")] public static extern void keybd_event(byte vk, byte scan, uint f, UIntPtr e);
  public static List<IntPtr> Windows() {
    var list = new List<IntPtr>();
    EnumWindows((h, l) => { if (IsWindowVisible(h)) list.Add(h); return true; }, IntPtr.Zero);
    return list;
  }
  public static string Title(IntPtr h) { var s = new StringBuilder(512); GetWindowText(h, s, s.Capacity); return s.ToString(); }
  public static RECT Bounds(IntPtr h) { RECT r; DwmGetWindowAttribute(h, 9, out r, Marshal.SizeOf(typeof(RECT))); return r; }
}
'@
}
[void][WinAuto]::SetProcessDpiAwarenessContext([IntPtr]-4)

function Get-Windows {
  foreach ($h in [WinAuto]::Windows()) {
    $title = [WinAuto]::Title($h)
    if (-not $title) { continue }
    $r = [WinAuto]::Bounds($h)
    if ($r.Right - $r.Left -le 1) { continue }
    $procId = 0; [void][WinAuto]::GetWindowThreadProcessId($h, [ref]$procId)
    $name = try { (Get-Process -Id $procId).ProcessName } catch { '?' }
    [pscustomobject]@{ Handle = $h; Process = $name; Min = [WinAuto]::IsIconic($h); X = $r.Left; Y = $r.Top; W = $r.Right - $r.Left; H = $r.Bottom - $r.Top; Title = $title }
  }
}

function Find-Window([string]$text) {
  $found = @(Get-Windows | Where-Object { $_.Title -like "*$text*" })
  if ($found.Count -eq 0) { throw "No window title contains '$text'" }
  if ($found.Count -gt 1) { Write-Warning "$($found.Count) windows match '$text'; using the first: $($found[0].Title)" }
  $found[0]
}

function Mouse([uint32]$flags) { [WinAuto]::mouse_event($flags, 0, 0, 0, [UIntPtr]::Zero) }
$down = @{ left = 0x0002; right = 0x0008 }
$up = @{ left = 0x0004; right = 0x0010 }

switch ($Command) {
  'windows' {
    Get-Windows | Where-Object { -not $Match -or $_.Title -like "*$Match*" } |
      Format-Table Handle, Process, Min, X, Y, W, H, Title -AutoSize | Out-String -Width 300
  }
  'focus' {
    $w = Find-Window $Match
    if ([WinAuto]::IsIconic($w.Handle)) { [void][WinAuto]::ShowWindow($w.Handle, 9) }
    # Windows only lets a process take the foreground right after input, so tap Alt first.
    [WinAuto]::keybd_event(0x12, 0, 0, [UIntPtr]::Zero); [WinAuto]::keybd_event(0x12, 0, 2, [UIntPtr]::Zero)
    [void][WinAuto]::SetForegroundWindow($w.Handle)
    "focused: $($w.Title)"
  }
  'shot' {
    if (-not $Out) { throw '-Out is required' }
    if ($Match) {
      # PrintWindow draws the window even when others cover it; it renders the outer rect, shadow borders included.
      $w = Find-Window $Match
      $area = [System.Drawing.Rectangle]::new($w.X, $w.Y, $w.W, $w.H)
      $outer = New-Object WinAuto+RECT
      [void][WinAuto]::GetWindowRect($w.Handle, [ref]$outer)
      $full = [System.Drawing.Bitmap]::new($outer.Right - $outer.Left, $outer.Bottom - $outer.Top)
      $g = [System.Drawing.Graphics]::FromImage($full)
      $hdc = $g.GetHdc()
      $ok = [WinAuto]::PrintWindow($w.Handle, $hdc, 2)
      $g.ReleaseHdc($hdc); $g.Dispose()
      if (-not $ok) { throw "PrintWindow failed for '$($w.Title)'" }
      $bmp = $full.Clone([System.Drawing.Rectangle]::new($w.X - $outer.Left, $w.Y - $outer.Top, $w.W, $w.H), $full.PixelFormat)
      $full.Dispose()
    } else {
      if ($Rect) { $area = [System.Drawing.Rectangle]::new($Rect[0], $Rect[1], $Rect[2], $Rect[3]) }
      else { $area = [System.Windows.Forms.SystemInformation]::VirtualScreen }
      $bmp = [System.Drawing.Bitmap]::new($area.Width, $area.Height)
      $g = [System.Drawing.Graphics]::FromImage($bmp)
      $g.CopyFromScreen($area.Location, [System.Drawing.Point]::Empty, $area.Size)
      $g.Dispose()
    }
    if ($Scale -ne 1) {
      $small = [System.Drawing.Bitmap]::new([int]($area.Width * $Scale), [int]($area.Height * $Scale))
      $g = [System.Drawing.Graphics]::FromImage($small)
      $g.InterpolationMode = 'HighQualityBicubic'
      $g.DrawImage($bmp, 0, 0, $small.Width, $small.Height)
      $g.Dispose(); $bmp.Dispose(); $bmp = $small
    }
    $path = [System.IO.Path]::GetFullPath($Out)
    $bmp.Save($path, [System.Drawing.Imaging.ImageFormat]::Png)
    $size = "$($bmp.Width)x$($bmp.Height)"
    $bmp.Dispose()
    "saved $path ($size); screen = ($($area.X) + px / $Scale, $($area.Y) + py / $Scale)"
  }
  'move' { [void][WinAuto]::SetCursorPos($X, $Y) }
  'click' {
    [void][WinAuto]::SetCursorPos($X, $Y); Start-Sleep -Milliseconds 60
    foreach ($i in 1..($(if ($Double) { 2 } else { 1 }))) { Mouse $down[$Button]; Mouse $up[$Button]; Start-Sleep -Milliseconds 40 }
  }
  'drag' {
    # HTML drag and drop in Electron needs a pause after the press and real intermediate moves.
    [void][WinAuto]::SetCursorPos($X, $Y); Start-Sleep -Milliseconds 100
    Mouse $down.left; Start-Sleep -Milliseconds 150
    foreach ($i in 1..$Steps) {
      [void][WinAuto]::SetCursorPos([int]($X + ($ToX - $X) * $i / $Steps), [int]($Y + ($ToY - $Y) * $i / $Steps))
      Start-Sleep -Milliseconds 20
    }
    Start-Sleep -Milliseconds 300
    Mouse $up.left
  }
  'keys' { [System.Windows.Forms.SendKeys]::SendWait($Text) }
  'type' { [System.Windows.Forms.SendKeys]::SendWait(($Text -replace '([+^%~(){}\[\]])', '{$1}')) }
  'paste' {
    # Typed keys go through the IME, so text is pasted instead; the user's clipboard text is put back afterwards.
    $saved = [System.Windows.Forms.Clipboard]::GetText()
    [System.Windows.Forms.Clipboard]::SetText($Text)
    [System.Windows.Forms.SendKeys]::SendWait('^v')
    Start-Sleep -Milliseconds 300
    if ($saved) { [System.Windows.Forms.Clipboard]::SetText($saved) } else { [System.Windows.Forms.Clipboard]::Clear() }
  }
  'wait' { Start-Sleep -Milliseconds $Ms }
}
