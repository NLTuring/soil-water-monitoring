$ErrorActionPreference = 'Stop'
$projectRoot = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..'))
$source = Join-Path $projectRoot 'Core\Src\i2c.c'
$cases = @(
    'already_idle', 'mcu_holds_sda', 'slave_releases_1', 'slave_releases_5',
    'slave_releases_9', 'sda_stuck', 'scl_stuck', 'clock_stretch',
    'clock_stretch_timeout', 'stop_scl_stuck', 'stop_sda_stuck',
    'init_failure', 'af_sda_low', 'af_scl_low', 'tick_wrap',
    'diagnostic_snapshot', 'repeat_recovery'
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
        $output = & '.\build\i2c2_host.exe' $case 2>&1
        $caseCode = $LASTEXITCODE
        foreach ($line in $output) { $result.Add([string]$line); Write-Output $line }
        if ($caseCode -ne 0) { throw "Host scenario failed: $case" }
    }
    $summary = 'PASS: ' + $cases.Count + ' independent process scenarios against actual i2c.c. No board/hardware validation performed.'
    $result.Add($summary)
    Write-Output $summary
} finally {
    $result | Set-Content -LiteralPath (Join-Path $PSScriptRoot 'last_run.txt') -Encoding UTF8
    Pop-Location
}
