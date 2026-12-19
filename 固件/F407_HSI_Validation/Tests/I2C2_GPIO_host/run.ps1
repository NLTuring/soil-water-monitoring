$ErrorActionPreference = 'Stop'
$projectRoot = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..'))
$source = Join-Path $projectRoot 'Core\Src\i2c2_gpio_diag.c'
$cases = @(
    'read_mid', 'read_did_2260', 'read_did_2261', 'read_zero',
    'nack_addr_w', 'nack_reg', 'nack_addr_r', 'idle_scl_low', 'idle_sda_low',
    'write_stretch', 'write_stretch_timeout', 'read_stretch', 'read_stretch_timeout',
    'write_one_held_low', 'restart_sda_low', 'stop_scl_low', 'stop_sda_low',
    'post_stop_sda_low', 'bad_reg', 'null_value', 'null_diag', 'mcu_held_sda',
    'timer_initial_stuck', 'timer_mid_transfer', 'timer_bad_hclk', 'timer_wrap'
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
        $output = & '.\build\gpio_diag_host.exe' $case 2>&1
        $caseCode = $LASTEXITCODE
        foreach ($line in $output) { $result.Add([string]$line); Write-Output $line }
        if ($caseCode -ne 0) { throw "Host scenario failed: $case" }
    }
    $summary = 'PASS: ' + $cases.Count + ' independent process scenarios against actual i2c2_gpio_diag.c. No hardware validation performed.'
    $result.Add($summary)
    Write-Output $summary
} finally {
    $result | Set-Content -LiteralPath (Join-Path $PSScriptRoot 'last_run.txt') -Encoding UTF8
    Pop-Location
}
