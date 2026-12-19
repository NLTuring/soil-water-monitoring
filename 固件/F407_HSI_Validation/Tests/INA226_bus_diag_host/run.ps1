$ErrorActionPreference = 'Stop'
$projectRoot = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..'))
$source = Join-Path $projectRoot 'Core\Src\ina226_bus_diag.c'
$cases = @(
    'startup_delay_and_registers', 'probe_failure_evidence', 'hardware_success_once',
    'init_failure_still_soft', 'recovery_failure_still_soft',
    'wrong_manufacturer', 'wrong_die', 'manufacturer_transfer_failure',
    'die_transfer_failure', 'die_revision_accepted', 'stage_spacing',
    'retry_from_completion', 'stale_round_id_cleared', 'startup_tick_wrap', 'retry_tick_wrap'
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
            $ErrorActionPreference = 'Continue'
            $output = & '.\build\ina226_bus_diag_host.exe' $case 2>&1
            $caseCode = $LASTEXITCODE
        } finally { $ErrorActionPreference = $savedPreference }
        foreach ($line in $output) { $result.Add([string]$line); Write-Output $line }
        if ($caseCode -ne 0) { throw "Host scenario failed: $case" }
    }
    $summary = 'PASS: ' + $cases.Count + ' independent process scenarios. Host mocks only; no hardware validation.'
    $result.Add($summary)
    Write-Output $summary
} finally {
    $result | Set-Content -LiteralPath (Join-Path $PSScriptRoot 'last_run.txt') -Encoding UTF8
    Pop-Location
}
