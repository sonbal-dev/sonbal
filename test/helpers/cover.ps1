# A stand-in for the user's maximized window (Task 26's field check): a borderless, maximized window of its own process
# that takes the foreground. Its first output line is its handle (a decimal number). Its caller closes it by ending the
# process; -Seconds closes it by itself in case the caller does not.
param([int]$Seconds = 300)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class CoverForeground {
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] [return: MarshalAs(UnmanagedType.Bool)] static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] [return: MarshalAs(UnmanagedType.Bool)] static extern bool BringWindowToTop(IntPtr h);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, IntPtr pid);
  [DllImport("user32.dll")] [return: MarshalAs(UnmanagedType.Bool)] static extern bool AttachThreadInput(uint a, uint b, bool attach);
  [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();
  // A process started in the background may not take the foreground by itself: it joins the input of the foreground
  // window's thread for the moment it brings its window forward.
  public static bool Take(IntPtr h) {
    IntPtr now = GetForegroundWindow();
    if (now == h) return true;
    uint me = GetCurrentThreadId();
    uint other = now == IntPtr.Zero ? 0 : GetWindowThreadProcessId(now, IntPtr.Zero);
    bool attached = other != 0 && other != me && AttachThreadInput(me, other, true);
    try { BringWindowToTop(h); SetForegroundWindow(h); } finally { if (attached) AttachThreadInput(me, other, false); }
    return GetForegroundWindow() == h;
  }
}
'@
$form = New-Object System.Windows.Forms.Form
$form.Text = 'Test cover window'
$form.FormBorderStyle = [System.Windows.Forms.FormBorderStyle]::None
$form.WindowState = [System.Windows.Forms.FormWindowState]::Maximized
$form.BackColor = [System.Drawing.Color]::FromArgb(40, 90, 140)
$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = [Math]::Max(1, $Seconds) * 1000
$timer.add_Tick({ $form.Close() })
$form.add_Shown({
  $form.Activate()
  [void][CoverForeground]::Take($form.Handle)
  [Console]::Out.WriteLine($form.Handle.ToInt64())
  [Console]::Out.Flush()
  $timer.Start()
})
[System.Windows.Forms.Application]::Run($form)
