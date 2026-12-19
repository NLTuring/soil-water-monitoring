$ErrorActionPreference = 'Stop'
$projectRoot = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..'))
$source = Join-Path $projectRoot 'Core\Src\rs485_probe_test.c'
$cases = @(
    'startup_and_request', 'manual_response_crc_and_values', 'negative_tenth',
    'signed_minimum', 'zero_values_are_valid', 'bad_crc', 'wrong_address',
    'wrong_function', 'wrong_byte_count', 'truncated_frame', 'extra_byte',
    'modbus_exception', 'bad_exception_crc', 'timeout_and_retry',
    'twelve_ms_frame_gap', 'poll_tick_behind_irq', 'late_response_rejected', 'idle_noise_discarded',
    'local_echo_ignored', 'immediate_first_byte', 'tx_timeout_releases_direction',
    'tx_error_releases_direction', 'uart_receive_error',
    'rx_callback_defers_hal_error_rearm', 'receive_rearm_failure',
    'rx_ring_overflow', 'oversize_frame', 'failed_sample_keeps_last_values_invalid',
    'tick_wrap', 'uart_init_failure', 'other_uart_callbacks_ignored'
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
            $output = & '.\build\rs485_host.exe' $case 2>&1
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
