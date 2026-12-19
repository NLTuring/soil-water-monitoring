$ErrorActionPreference = 'Stop'
$projectRoot = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..'))
$source = Join-Path $projectRoot 'Core\Src\ina226_test.c'
$cases = @(
    'startup_delay', 'config_identity_revision', 'conversion_wait',
    'positive_sample', 'negative_sample', 'overflow_sample',
    'disconnect_recovery', 'calibration_reset', 'conversion_timeout',
    'wrong_manufacturer', 'wrong_die', 'readback_mismatch',
    'read_shunt_failure', 'read_bus_failure', 'read_current_failure',
    'read_power_failure', 'read_calibration_failure', 'i2c_init_recovery',
    'tick_wrap', 'diagnostic_evidence_recovery',
    'recovery_scl_low', 'recovery_sda_low', 'recovery_init_failed',
    'recovery_idle_failed', 'recovery_retry_tick_wrap'
)
$result = [Collections.Generic.List[string]]::new()
Push-Location -LiteralPath $PSScriptRoot
try {
    New-Item -ItemType Directory -Path 'build' -Force | Out-Null
    $result.Add('Actual source: ' + $source)
    $result.Add('SHA256: ' + (Get-FileHash -LiteralPath $source -Algorithm SHA256).Hash)
    $result.Add('Run time: ' + (Get-Date -Format 'yyyy-MM-dd HH:mm:ss zzz'))
    $buildOutput = & $env:ComSpec /d /c (Join-Path $PSScriptRoot 'build_host.cmd') 2>&1
    $buildCode = $LASTEXITCODE
    foreach ($line in $buildOutput) { $result.Add([string]$line); Write-Output $line }
    if ($buildCode -ne 0) { throw "Host compilation failed: $buildCode" }
    foreach ($case in $cases) {
        $savedPreference = $ErrorActionPreference
        try {
            # Windows PowerShell treats redirected native stderr as ErrorRecord.
            # Collect the full assertion/event dump before reporting a failed case.
            $ErrorActionPreference = 'Continue'
            $output = & '.\build\ina226_host.exe' $case 2>&1
            $caseCode = $LASTEXITCODE
        } finally {
            $ErrorActionPreference = $savedPreference
        }
        foreach ($line in $output) { $result.Add([string]$line); Write-Output $line }
        if ($caseCode -ne 0) { throw "Host scenario failed: $case" }
    }
    $summary = 'PASS: ' + $cases.Count + ' independent process scenarios. No board/hardware validation performed.'
    $result.Add($summary)
    Write-Output $summary
} finally {
    $result | Set-Content -LiteralPath (Join-Path $PSScriptRoot 'last_run.txt') -Encoding UTF8
    Pop-Location
}
