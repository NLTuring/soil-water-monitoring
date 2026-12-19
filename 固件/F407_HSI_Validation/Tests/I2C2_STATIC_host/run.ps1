$ErrorActionPreference = 'Stop'
$projectRoot = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..'))
$sources = @('Core\Src\i2c2_static_diag.c', 'Core\Src\usart1_test.c')
$cases = [Collections.Generic.List[string]]::new()
$cases.Add('boot_release')
foreach ($fromState in 0..3) {
    foreach ($toState in 0..3) { $cases.Add("transition_${fromState}_${toState}") }
}
foreach ($heldState in 0..3) { $cases.Add("hold_$heldState") }
@('scl_low_failure', 'scl_fault_release', 'sda_low_failure', 'external_scl_low',
  'external_sda_low', 'config_mismatch', 'tick_wrap', 'uart_main_only',
  'tx_full_release', 'raw_echo_handler_null', 'uart_poll_budget', 'uart2_callback_routing',
  'uart4_callback_routing') | ForEach-Object { $cases.Add($_) }
$result = [Collections.Generic.List[string]]::new()
Push-Location -LiteralPath $PSScriptRoot
try {
    New-Item -ItemType Directory -Path 'build' -Force | Out-Null
    foreach ($relativeSource in $sources) {
        $source = Join-Path $projectRoot $relativeSource
        $result.Add('Actual source: ' + $source)
        $result.Add('SHA256: ' + (Get-FileHash -LiteralPath $source -Algorithm SHA256).Hash)
    }
    $result.Add('Run time: ' + (Get-Date -Format 'yyyy-MM-dd HH:mm:ss zzz'))
    $buildOutput = & $env:ComSpec /d /c (Join-Path $PSScriptRoot 'build_host.cmd') 2>&1
    $buildCode = $LASTEXITCODE
    foreach ($line in $buildOutput) { $result.Add([string]$line); Write-Output $line }
    if ($buildCode -ne 0) { throw "Host compilation failed: $buildCode" }
    foreach ($mode in @(7,8)) {
        foreach ($case in $cases) {
            $output = & ".\build\r$mode\static_diag_host.exe" $case 2>&1
            $caseCode = $LASTEXITCODE
            foreach ($line in $output) { $message = "R$mode $line"; $result.Add($message); Write-Output $message }
            if ($caseCode -ne 0) { throw "R$mode scenario failed: $case" }
        }
    }
    $summary = "PASS: $($cases.Count * 2) runs ($($cases.Count) per UART4 owner: R7, R8); simulated HAL callbacks."
    $result.Add($summary)
    Write-Output $summary
} finally {
    $result | Set-Content -LiteralPath (Join-Path $PSScriptRoot 'last_run.txt') -Encoding UTF8
    Pop-Location
}
