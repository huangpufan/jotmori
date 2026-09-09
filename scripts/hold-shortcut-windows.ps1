param([ValidateSet('N','X')][string]$Key = 'X')
$ErrorActionPreference = 'Stop'
Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class ShortcutConflictProbe {
    [DllImport("user32.dll", SetLastError=true)] public static extern bool RegisterHotKey(IntPtr window, int id, uint modifiers, uint key);
    [DllImport("user32.dll", SetLastError=true)] public static extern bool UnregisterHotKey(IntPtr window, int id);
}
'@
# MOD_CONTROL | MOD_ALT | MOD_NOREPEAT. This console owns the test registration until Enter.
if (-not [ShortcutConflictProbe]::RegisterHotKey([IntPtr]::Zero, 8173, 0x4003, [uint32][char]$Key)) {
    throw "Ctrl+Alt+$Key is already occupied. Close the existing owner or use the other supported test key."
}
try { Write-Host "Holding Ctrl+Alt+$Key. Press Enter to release."; [void][Console]::ReadLine() }
finally { [void][ShortcutConflictProbe]::UnregisterHotKey([IntPtr]::Zero, 8173) }
