param(
    [Parameter(Mandatory = $true)][int]$AppProcessId,
    [ValidateRange(10, 600)][int]$DurationSeconds = 60,
    [string]$Output = 'windows-idle.json'
)
$ErrorActionPreference = 'Stop'
$application = Get-Process -Id $AppProcessId
if ($application.ProcessName -ne 'jotmori') { throw 'Select the jotmori process ID.' }
$os = Get-CimInstance Win32_OperatingSystem
$machine = Get-CimInstance Win32_ComputerSystem
$processor = Get-CimInstance Win32_Processor | Select-Object -First 1
$logicalProcessors = [int]$machine.NumberOfLogicalProcessors
$rows = [System.Collections.Generic.List[object]]::new()
$previous = @{}
$clock = [System.Diagnostics.Stopwatch]::StartNew()
$lastSeconds = 0.0
do {
    $processes = @(Get-CimInstance Win32_Process)
    $ids = [System.Collections.Generic.HashSet[int]]::new()
    [void]$ids.Add($AppProcessId)
    do {
        $changed = $false
        foreach ($child in $processes) {
            if ($ids.Contains([int]$child.ParentProcessId) -and $ids.Add([int]$child.ProcessId)) { $changed = $true }
        }
    } while ($changed)
    $counters = @(Get-CimInstance Win32_PerfRawData_PerfProc_Process | Where-Object { $ids.Contains([int]$_.IDProcess) })
    if (-not ($counters | Where-Object { [int]$_.IDProcess -eq $AppProcessId })) { throw 'The application exited during sampling.' }
    $seconds = $clock.Elapsed.TotalSeconds
    $cpuTicks = 0.0
    $current = @{}
    $changedProcesses = $false
    foreach ($counter in $counters) {
        # ElapsedTime identifies the process lifetime and prevents PID-reuse counter subtraction.
        $key = "$($counter.IDProcess):$($counter.ElapsedTime)"
        $current[$key] = [double]$counter.PercentProcessorTime
        if ($previous.ContainsKey($key)) { $cpuTicks += [Math]::Max(0, $current[$key] - $previous[$key]) }
        else { $changedProcesses = $true }
    }
    if ($previous.Count -gt 0) {
        if ($previous.Count -ne $current.Count) { $changedProcesses = $true }
        $rows.Add([pscustomobject]@{
            elapsed_seconds = $seconds
            interval_seconds = $seconds - $lastSeconds
            private_working_set_bytes = [long](($counters | Measure-Object WorkingSetPrivate -Sum).Sum)
            cpu_percent_machine = 100 * ($cpuTicks / 10000000) / ($seconds - $lastSeconds) / $logicalProcessors
            process_count = $counters.Count
            process_ids = @($counters | ForEach-Object { [int]$_.IDProcess })
            process_set_changed = $changedProcesses
        })
    } else {
        # The first reading establishes the CPU baseline.
        $baselineSeconds = $seconds
    }
    $previous = $current
    $lastSeconds = $seconds
    $remaining = $DurationSeconds - ($seconds - $baselineSeconds)
    if ($remaining -gt 0) {
        Start-Sleep -Milliseconds ([int][Math]::Ceiling([Math]::Min(1, $remaining) * 1000))
    }
} while ($remaining -gt 0)
$measuredSeconds = ($rows | Measure-Object interval_seconds -Sum).Sum
$weightedCpu = ($rows | ForEach-Object { $_.cpu_percent_machine * $_.interval_seconds } | Measure-Object -Sum).Sum / $measuredSeconds
$peakMemory = ($rows | Measure-Object private_working_set_bytes -Maximum).Maximum
$summary = [ordered]@{
    measured_at = (Get-Date).ToString('o')
    windows = "$($os.Caption) $($os.Version) build $($os.BuildNumber)"
    cpu = $processor.Name
    logical_processors = $logicalProcessors
    ram_bytes = [long]$machine.TotalPhysicalMemory
    app_sha256 = (Get-FileHash $application.Path -Algorithm SHA256).Hash
    scope = 'jotmori and live descendants, including its WebView2 processes'
    duration_seconds = $measuredSeconds
    mean_private_working_set_mb = ($rows | Measure-Object private_working_set_bytes -Average).Average / 1000000
    peak_private_working_set_mb = $peakMemory / 1000000
    average_cpu_percent_machine = $weightedCpu
    process_set_changed = @($rows | Where-Object process_set_changed).Count -gt 0
    memory_target_met = $peakMemory -le 150000000
    cpu_target_met = $weightedCpu -lt 0.5
    note = 'If the process set changes, newly created/terminated process CPU is incomplete; repeat a stable idle run. Recall latency is not measured by this script.'
    samples = $rows
}
$summary | ConvertTo-Json -Depth 6 | Set-Content -Encoding UTF8 $Output
[pscustomobject]$summary | Select-Object -Property windows, peak_private_working_set_mb, average_cpu_percent_machine, process_set_changed, memory_target_met, cpu_target_met | Format-List
Write-Host "Saved $Output"
