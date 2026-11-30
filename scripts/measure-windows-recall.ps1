<#
.SYNOPSIS
Measure resident recall on a disposable Windows Jotmori instance.
.DESCRIPTION
Start the QA executable with a dedicated app.jotmori.qa.* profile, a saved
plain-text fixture, Ctrl+Alt+Shift+F9 and a loopback WebView2 debugging port.
Run on the interactive desktop with the note visible. Supply the SHA256 of its
UTF-8 text, the QA PID, and the phase-1 release manifest. Example:
  .\scripts\measure-windows-recall.ps1 -AppProcessId 1234 -Port 9222 -NoteSha256 <hash> -ReleaseManifest .\artifacts\markdown-benchmark\0.1.3\release-latest.json
The small helper window receives foreground focus while the QA window is hidden.
Foreground interference or a missed input invalidates the run. Inspect its JSON
before starting another run. The script leaves the QA instance running.
#>
param(
    [Parameter(Mandatory)][int]$AppProcessId,
    [Parameter(Mandatory)][ValidateRange(1,65535)][int]$Port,
    [Parameter(Mandatory)][ValidatePattern('^[a-fA-F0-9]{64}$')][string]$NoteSha256,
    [Parameter(Mandatory)][string]$ReleaseManifest,
    [ValidateRange(100,10000)][int]$N = 100,
    [string]$Output = 'windows-recall-latency.json'
)
$ErrorActionPreference = 'Stop'
if (Test-Path -LiteralPath $Output) { throw "Output already exists: $Output" }
$app = Get-Process -Id $AppProcessId
if ($app.ProcessName -ne 'jotmori') { throw 'Select the visible QA jotmori window.' }
$manifest = Get-Content -Raw -Encoding UTF8 -LiteralPath $ReleaseManifest | ConvertFrom-Json

# Prove which browser owns the port before attaching or performing any UI action.
$listeners = @(Get-NetTCPConnection -State Listen -LocalPort $Port)
if ($listeners.Count -ne 1 -or $listeners[0].LocalAddress -ne '127.0.0.1') { throw 'Expected a private IPv4 loopback listener.' }
$browser = Get-CimInstance Win32_Process -Filter "ProcessId=$($listeners[0].OwningProcess)"
if ($browser.ParentProcessId -ne $AppProcessId -or $browser.Name -ne 'msedgewebview2.exe') { throw 'Port is not owned by the selected QA WebView2.' }
$pages = @(Invoke-RestMethod "http://127.0.0.1:$Port/json/list" | ForEach-Object { $_ } | Where-Object { $_.type -eq 'page' -and $_.url -match '^https?://tauri\.localhost/' })
if ($pages.Count -ne 1) { throw 'Expected exactly one Tauri page.' }

Add-Type -ReferencedAssemblies System.Windows.Forms,System.Drawing -TypeDefinition @'
using System;
using System.Diagnostics;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Threading;
using System.Windows.Forms;

public sealed class RecallKeyboard : IDisposable {
    [StructLayout(LayoutKind.Sequential)] struct Key {
        public ushort vk, scan;
        public uint flags, time;
        public UIntPtr tag;
    }
    [StructLayout(LayoutKind.Sequential)] struct Mouse {
        public int x, y;
        public uint data, flags, time;
        public UIntPtr tag;
    }
    [StructLayout(LayoutKind.Explicit)] struct Payload {
        [FieldOffset(0)] public Key key;
        [FieldOffset(0)] public Mouse mouse; // determines the native INPUT union size
    }
    [StructLayout(LayoutKind.Sequential)] struct Input { public uint type; public Payload payload; }
    [StructLayout(LayoutKind.Sequential)] struct HookInput { public uint vk, scan, flags, time; public UIntPtr tag; }
    delegate IntPtr Hook(int code, IntPtr message, IntPtr data);
    [DllImport("user32", SetLastError=true)] static extern uint SendInput(uint n, Input[] inputs, int size);
    [DllImport("user32")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32")] static extern short GetAsyncKeyState(int key);
    [DllImport("user32")] public static extern bool IsWindowVisible(IntPtr hwnd);
    [DllImport("user32")] static extern uint GetWindowThreadProcessId(IntPtr hwnd, out int pid);
    delegate bool Visit(IntPtr hwnd, IntPtr arg);
    [DllImport("user32")] static extern bool EnumWindows(Visit call, IntPtr arg);
    [DllImport("user32",CharSet=CharSet.Unicode)] static extern int GetClassName(IntPtr hwnd, System.Text.StringBuilder name, int size);
    [DllImport("user32",SetLastError=true)] static extern IntPtr SetWindowsHookEx(int kind, Hook call, IntPtr module, uint thread);
    [DllImport("user32")] static extern bool UnhookWindowsHookEx(IntPtr hook);
    [DllImport("user32")] static extern IntPtr CallNextHookEx(IntPtr hook, int code, IntPtr msg, IntPtr data);
    [DllImport("kernel32",SetLastError=true)] static extern IntPtr CreateWaitableTimerEx(IntPtr attrs, string name, uint flags, uint access);
    [DllImport("kernel32")] static extern bool SetWaitableTimer(IntPtr timer, ref long due, int period, IntPtr callback, IntPtr arg, bool resume);
    [DllImport("kernel32")] static extern uint WaitForSingleObject(IntPtr handle, uint timeout);
    [DllImport("kernel32")] static extern bool CancelWaitableTimer(IntPtr timer);
    [DllImport("kernel32")] static extern bool CloseHandle(IntPtr handle);
    [DllImport("kernel32",CharSet=CharSet.Unicode)] static extern IntPtr GetModuleHandle(string name);

    readonly IntPtr target;
    readonly int pid;
    readonly UIntPtr tag = new UIntPtr((uint)new Random().Next(1, Int32.MaxValue));
    readonly Thread thread;
    readonly ManualResetEvent ready = new ManualResetEvent(false);
    readonly Hook filter;
    Form sink;
    IntPtr sinkWindow, hook, timer;
    Exception setupError;
    volatile bool chord, diverted;
    public static double Now() { return 1000.0 * Stopwatch.GetTimestamp() / Stopwatch.Frequency; }
    public static IntPtr VisibleMain(int pid) {
        IntPtr result = IntPtr.Zero;
        EnumWindows(delegate(IntPtr h, IntPtr arg) {
            int owner;
            if (GetWindowThreadProcessId(h, out owner) != 0 && owner == pid && IsWindowVisible(h)) {
                var name = new System.Text.StringBuilder(100);
                GetClassName(h, name, name.Capacity);
                if (name.ToString() == "Tauri Window") { result = h; return false; }
            }
            return true;
        }, IntPtr.Zero);
        if (result == IntPtr.Zero) throw new Exception("QA main window is not visible");
        return result;
    }
    public RecallKeyboard(IntPtr window, int process) {
        target = window; pid = process; filter = Filter;
        thread = new Thread(RunSink); thread.IsBackground = true;
        thread.SetApartmentState(ApartmentState.STA); thread.Start();
        if (!ready.WaitOne(5000) || setupError != null) throw new Exception("QA input guard unavailable", setupError);
    }
    void RunSink() {
        try {
            using (sink = new Form()) {
                sink.Text = "Jotmori recall measurement"; sink.ClientSize = new System.Drawing.Size(240,36);
                sink.ShowInTaskbar = false; sinkWindow = sink.Handle;
                hook = SetWindowsHookEx(13, filter, GetModuleHandle(null), 0);
                if (hook == IntPtr.Zero) throw new Win32Exception();
                timer = CreateWaitableTimerEx(IntPtr.Zero,null,2,0x00100002);
                if (timer == IntPtr.Zero) throw new Win32Exception();
                sink.Shown += delegate { ready.Set(); };
                Application.Run(sink);
            }
        } catch(Exception ex) { setupError = ex; }
        finally {
            if (timer != IntPtr.Zero) CloseHandle(timer);
            if (hook != IntPtr.Zero) UnhookWindowsHookEx(hook);
            ready.Set();
        }
    }
    bool IsTarget(IntPtr window) {
        int owner;
        return window == target && GetWindowThreadProcessId(window, out owner) != 0 && owner == pid;
    }
    // Only our tagged injections are filtered. No physical key is recorded or suppressed.
    IntPtr Filter(int code, IntPtr msg, IntPtr data) {
        if (code >= 0 && ((HookInput)Marshal.PtrToStructure(data, typeof(HookInput))).tag == tag) {
            var fg = GetForegroundWindow();
            if (!IsTarget(fg) && !(chord && fg == sinkWindow)) { diverted = true; return new IntPtr(1); }
        }
        return CallNextHookEx(IntPtr.Zero, code, msg, data);
    }
    public void PrepareHidden() {
        if (IsWindowVisible(target)) throw new Exception("QA window is still visible");
        if (GetForegroundWindow() != sinkWindow) sink.Invoke(new Action(sink.Activate));
        // Let the previous hide and foreground transfer settle before starting QPC.
        Thread.Sleep(150);
        if (GetForegroundWindow() != sinkWindow) throw new Exception("QA helper has no foreground input");
    }
    public void WaitForeground() {
        if (IsTarget(GetForegroundWindow())) return;
        // Windows may announce foreground transfer before the actual input queue
        // switches. Sample only that native guard with a 1 ms high-resolution timer.
        long due = -10000;
        if (!SetWaitableTimer(timer,ref due,1,IntPtr.Zero,IntPtr.Zero,false)) throw new Win32Exception();
        try {
            double until = Now()+5000;
            while (!IsTarget(GetForegroundWindow())) {
                if (Now()>=until || WaitForSingleObject(timer,1000)!=0)
                    throw new TimeoutException("Global shortcut did not foreground the QA window");
            }
        } finally { CancelWaitableTimer(timer); }
    }
    Input KeyEvent(ushort vk, ushort scan, uint flags) {
        var input = new Input(); input.type = 1;
        input.payload.key = new Key { vk = vk, scan = scan, flags = flags, tag = tag }; return input;
    }
    double Send(Input[] input, bool shortcut) {
        foreach (int key in new int[]{16,17,18,91,92,120})
            if (GetAsyncKeyState(key) < 0) throw new Exception("A shortcut key is already down");
        chord = shortcut; diverted = false;
        var fg = GetForegroundWindow();
        if (shortcut ? (fg != sinkWindow || IsWindowVisible(target)) : (!IsTarget(fg) || !IsWindowVisible(target))) {
            int owner; GetWindowThreadProcessId(fg,out owner);
            throw new Exception(String.Format("Unsafe input destination: foreground={0} (PID {1}), QA={2} visible={3}, helper={4}",
                fg,owner,target,IsWindowVisible(target),sinkWindow));
        }
        double start = Now();
        if (SendInput((uint)input.Length, input, Marshal.SizeOf(typeof(Input))) != input.Length || diverted)
            throw new Exception("Keyboard injection interrupted");
        return start;
    }
    public double Recall() {
        ushort[] keys = {17,18,16,120}; var events = new Input[8];
        for (int i=0; i<4; ++i) { events[i] = KeyEvent(keys[i],0,0); events[7-i] = KeyEvent(keys[i],0,2); }
        return Send(events,true);
    }
    public double Character(char marker) {
        WaitForeground();
        return Send(new[]{KeyEvent(0,marker,4),KeyEvent(0,marker,6)},false);
    }
    public void Erase() { Send(new[]{KeyEvent(8,0,0),KeyEvent(8,0,2)},false); }
    public void WaitVisible(bool state) {
        double until = Now()+5000;
        while (IsWindowVisible(target) != state) {
            if (Now()>until) throw new TimeoutException("QA window did not change visibility");
            Thread.Sleep(1);
        }
    }
    public void Dispose() {
        if (thread.IsAlive) { sink.Invoke(new Action(sink.Close)); thread.Join(); }
        ready.Dispose();
    }
}
'@

$ws = [Net.WebSockets.ClientWebSocket]::new()
$keyboard = $null
$serial = 0
# A persistent CDP socket only observes the input path. All measured key events
# go through Windows. Each command has a real I/O deadline (including hidden tabs).
function Invoke-Cdp($method, $parameters) {
    $id = ++$script:serial
    $cancel = [Threading.CancellationTokenSource]::new(10000)
    try {
        $json = @{ id=$id; method=$method; params=$parameters } | ConvertTo-Json -Compress -Depth 10
        $bytes = [ArraySegment[byte]]::new([Text.Encoding]::UTF8.GetBytes($json))
        $null = $ws.SendAsync($bytes, 'Text', $true, $cancel.Token).GetAwaiter().GetResult()
        $buffer = [ArraySegment[byte]]::new([byte[]]::new(16384))
        do {
            $stream = [IO.MemoryStream]::new()
            try {
                do {
                    $frame = $ws.ReceiveAsync($buffer,$cancel.Token).GetAwaiter().GetResult()
                    if ($frame.MessageType -eq 'Close') { throw 'QA page closed its socket' }
                    $stream.Write($buffer.Array,0,$frame.Count)
                } until ($frame.EndOfMessage)
                $reply = [Text.Encoding]::UTF8.GetString($stream.ToArray()) | ConvertFrom-Json
            } finally { $stream.Dispose() }
        } until ($reply.id -eq $id)
        if ($reply.error) { throw "$method failed: $($reply.error.message)" }
        $reply.result
    } finally { $cancel.Dispose() }
}
function Eval-Page([string]$expression) {
    $result = Invoke-Cdp 'Runtime.evaluate' @{ expression=$expression; returnByValue=$true; awaitPromise=$true }
    if ($result.exceptionDetails) { throw "$($result.exceptionDetails.text) $($result.exceptionDetails.exception.description)" }
    $result.result.value
}
function Hash-Bytes([byte[]]$bytes) {
    $sha = [Security.Cryptography.SHA256]::Create()
    try { [BitConverter]::ToString($sha.ComputeHash($bytes)).Replace('-','').ToLowerInvariant() } finally { $sha.Dispose() }
}
function Clock-Pair {
    # The renderer sampled performance.now() between these two QPC readings.
    # Keep the narrowest interval; allow 1 ms extra for renderer clock quantization.
    $best = $null
    foreach ($probe in 1..3) {
        $start = [RecallKeyboard]::Now()
        $page = Eval-Page 'performance.now()'
        $end = [RecallKeyboard]::Now()
        $radius = ($end-$start)/2 + 1
        if (!$best -or $radius -lt $best.error_ms) {
            $best = @{ offset_ms=($start+$end)/2-$page; error_ms=$radius }
        }
    }
    $best
}
function Arm-Trial([int]$trial) {
    $marker = [char](0xE000 + ($trial % 0x1900))
    $null = Eval-Page "$probe.arm(String.fromCharCode($([int]$marker)))"
    @{ marker=$marker; clock=(Clock-Pair) }
}
$setup = @'
(() => {
  const editor = document.querySelector('#editor'), label = document.querySelector('#save-label');
  const status = document.querySelector('#save-status');
  const saved = () => {
    const state = status.getAttribute('data-save-state');
    return state === null ? label.textContent === '\u5df2\u4fdd\u5b58' : state === 'saved';
  };
  if (!editor || !saved() || editor.disabled || editor.readOnly ||
      editor.selectionStart !== editor.selectionEnd) throw Error('Expected saved plain-text fixture and collapsed caret');
  const base = editor.value;
  const editable = () => document.hasFocus() && document.activeElement === editor && !editor.disabled &&
    !editor.readOnly && editor.getClientRects().length > 0;
  const probe = window.__jotmoriRecall = {
    ready() {
      if (editable()) return true;
      return new Promise(resolve => {
        const check = () => {
          if (!editable()) return;
          for (const event of ['focus','focusin','visibilitychange']) window.removeEventListener(event,check,true);
          resolve(true);
        };
        for (const event of ['focus','focusin','visibilitychange']) window.addEventListener(event,check,true);
        check();
      });
    },
    arm(ch) {
      if (!saved() || editor.value !== base || base.includes(ch) || editor.selectionStart !== editor.selectionEnd)
        throw Error('Fixture or saved state changed');
      const pos = editor.selectionStart;
      const expected = base.slice(0,pos) + ch + base.slice(pos);
      probe.input = new Promise(resolve => {
        editor.addEventListener('input', event => {
          const at = performance.now();
          resolve({at, valid: event.isTrusted && event.inputType === 'insertText' &&
            event.data === ch && editable() && editor.value === expected});
        }, {capture:true,once:true});
      });
      probe.cleared = () => new Promise(resolve => {
        editor.addEventListener('input', event => {
          resolve(event.isTrusted && event.inputType === 'deleteContentBackward' && editor.value === base);
        }, {capture:true,once:true});
      });
      return true;
    },
    saved() {
      if (editor.value !== base) throw Error('Original note was not restored');
      if (saved()) return true;
      return new Promise(resolve => {
        const observer = new MutationObserver(() => {
          if (saved() && editor.value === base) { observer.disconnect(); resolve(true); }
        });
        observer.observe(status,{attributes:true,attributeFilter:['data-save-state']});
        observer.observe(label,{subtree:true,childList:true,characterData:true});
      });
    },
    hide() { if (!saved() || editor.value !== base) throw Error('Unsafe hide'); document.querySelector('#hide').click(); }
  };
  return base;
})()
'@

$os = Get-CimInstance Win32_OperatingSystem
$machine = Get-CimInstance Win32_ComputerSystem
$rows = [Collections.Generic.List[object]]::new()
$report = [ordered]@{
    started_at=(Get-Date).ToString('o'); requested=$N; completed=0; complete=$false
    windows="$($os.Caption) $($os.Version) build $($os.BuildNumber)"
    cpu=(Get-CimInstance Win32_Processor | Select-Object -First 1).Name
    logical_processors=$machine.NumberOfLogicalProcessors; ram_bytes=[long]$machine.TotalPhysicalMemory
    webview2=(Get-Item -LiteralPath $browser.ExecutablePath).VersionInfo.ProductVersion
    app_pid=$AppProcessId; app_sha256=(Get-FileHash -LiteralPath $app.Path).Hash
    fixture_sha256=$NoteSha256; shortcut='Ctrl+Alt+Shift+F9'; assets=@()
    method='Win32 hidden -> SendInput chord -> native Unicode SendInput -> trusted #editor input with exact full value. QPC start, per-trial bracketed renderer clock; no polling of text.'
    first_hidden_seconds=30; minimum_hidden_settle_ms=150
    target_ms=200; p95_target_met=$null; samples=$rows
}
try {
    $uri = [uri]$pages[0].webSocketDebuggerUrl
    if ($uri.Host -ne '127.0.0.1' -or $uri.Port -ne $Port) { throw 'Unexpected target socket' }
    $ws.ConnectAsync($uri,[Threading.CancellationToken]::None).GetAwaiter().GetResult() | Out-Null
    $info = Eval-Page "window.__TAURI_INTERNALS__.invoke('desktop_info')"
    $qaDb = [IO.Path]::GetFullPath($info.data_path)
    $profile = Split-Path -Parent $qaDb
    if ((Split-Path -Parent $profile) -ne $env:LOCALAPPDATA -or (Split-Path -Leaf $profile) -notmatch '^app\.jotmori\.qa\.[a-z0-9.-]+$' -or
        (Split-Path -Leaf $qaDb) -ne 'notes.db' -or $info.shortcut -ne $report.shortcut -or $info.shortcut_error) {
        throw 'Expected a disposable QA database and successfully registered QA shortcut.'
    }
    $report.profile = Split-Path -Leaf $profile
    $null = Invoke-Cdp 'Page.enable' @{}
    $tree = (Invoke-Cdp 'Page.getResourceTree' @{}).frameTree
    foreach ($asset in $manifest.frontend.assets) {
        $resources = @($tree.resources | Where-Object { ([uri]$_.url).AbsolutePath -eq "/assets/$($asset.filename)" })
        if ($resources.Count -ne 1) { throw "Missing loaded resource: $($asset.filename)" }
        $content = Invoke-Cdp 'Page.getResourceContent' @{frameId=$tree.frame.id; url=$resources[0].url}
        $data = if ($content.base64Encoded) { [Convert]::FromBase64String($content.content) } else { [Text.Encoding]::UTF8.GetBytes($content.content) }
        $hash = Hash-Bytes $data
        if ($hash -ne $asset.sha256) { throw "Loaded asset mismatch: $($asset.filename)" }
        $report.assets += @{url=$resources[0].url; sha256=$hash}
    }
    $fixture = Eval-Page $setup
    $bytes = [Text.Encoding]::UTF8.GetBytes($fixture)
    if ((Hash-Bytes $bytes) -ne $NoteSha256) { throw 'Active note is not the specified synthetic fixture' }
    $report.fixture_bytes = $bytes.Length
    $keyboard = [RecallKeyboard]::new([RecallKeyboard]::VisibleMain($AppProcessId),$AppProcessId)
    $probe = 'window.__jotmoriRecall'
    # Arm and synchronize while visible. Touching the renderer once hidden could
    # pre-warm a sleeping WebView and bias the first native input.
    $trial = Arm-Trial 1
    $null = Eval-Page "$probe.hide()"
    $keyboard.WaitVisible($false)
    Start-Sleep -Seconds $report.first_hidden_seconds
    for ($i=1; $i -le $N; $i++) {
        $report.current_trial = $i
        $marker = $trial.marker
        $clock = $trial.clock
        $keyboard.PrepareHidden()
        $start = $keyboard.Recall()
        $keyboard.WaitForeground()
        if (!(Eval-Page "$probe.ready()")) { throw 'Editor never became ready' }
        $sent = $keyboard.Character($marker)
        $inputEvent = Eval-Page "$probe.input"
        $confirmed = [RecallKeyboard]::Now()
        if (!$inputEvent.valid) { throw 'First native character failed the trusted DOM/value check' }
        $elapsed = $inputEvent.at + $clock.offset_ms - $start
        if ($elapsed+$clock.error_ms -lt $sent-$start -or $elapsed-$clock.error_ms -gt $confirmed-$start) { throw 'Clock bounds contradict native input ordering' }
        $row = [ordered]@{trial=$i; marker_code=[int]$marker; start_qpc_ms=$start; sent_ms=$sent-$start
            dom_perf_ms=$inputEvent.at; clock_offset_ms=$clock.offset_ms; clock_error_ms=$clock.error_ms
            latency_ms=$elapsed; confirmed_ms=$confirmed-$start; cleared_saved_hidden=$false}
        $rows.Add($row)
        $null = Eval-Page "$probe.erased=$probe.cleared(); true"
        $keyboard.Erase()
        if (!(Eval-Page "$probe.erased") -or !(Eval-Page "$probe.saved()")) { throw 'Cleanup input or save acknowledgement failed' }
        if ($i -lt $N) { $trial = Arm-Trial ($i+1) }
        $null = Eval-Page "$probe.hide()"
        $keyboard.WaitVisible($false)
        $row.cleared_saved_hidden = $true
        $report.completed = $i
    }
    $sorted = @($rows | ForEach-Object { $_.latency_ms } | Sort-Object)
    $rank = [int][Math]::Ceiling(0.95*$N)-1
    $report.min_ms = $sorted[0]
    $report.median_ms = ($sorted[[int][Math]::Floor(($N-1)/2)]+$sorted[[int][Math]::Floor($N/2)])/2
    $report.p95_ms = $sorted[$rank]
    $report.p95_confirmed_ms = @($rows | ForEach-Object { $_.confirmed_ms } | Sort-Object)[$rank]
    $report.max_ms = $sorted[-1]
    $report.p95_upper_ms = @($rows | ForEach-Object { [Math]::Min($_.confirmed_ms,$_.latency_ms+$_.clock_error_ms) } | Sort-Object)[$rank]
    $report.p95_lower_ms = @($rows | ForEach-Object { [Math]::Max($_.sent_ms,$_.latency_ms-$_.clock_error_ms) } | Sort-Object)[$rank]
    if ($report.p95_upper_ms -le 200) { $report.p95_target_met=$true }
    elseif ($report.p95_lower_ms -gt 200) { $report.p95_target_met=$false }
    $report.complete=$true
} catch {
    $report.failure = $_.Exception.Message
    throw
} finally {
    if ($keyboard) { $keyboard.Dispose() }
    $ws.Dispose()
    $report | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath $Output -Encoding UTF8
}

