$ErrorActionPreference = 'Stop'
$cases = @('probe_absent_no_send','startup_waits_for_air','exact_return_success',
 'sample_only_sent_once','busy_keeps_latest_sample','inflight_snapshot_and_latest_queue',
 'cached_sample_expires','probe_invalid_cancels_unsent','probe_invalid_during_inflight',
 'wrong_token','changed_data_with_valid_crc','bad_crc','bare_ok_is_not_data',
 'unterminated_return','transport_error_no_resend','late_result_rejected',
 'watchdog_then_orphan','submit_error_no_retry_old_sample','negative_temperature',
 'numeric_boundaries_and_sample_wrap','tick_wrap_cached_expiry','ten_real_sample_roundtrips',
 'status_and_other_commands','air_failure_clears_current_valid','log_backpressure_counted',
 'overflowing_return_number','future_irq_tick_is_not_expired')
$results = [Collections.Generic.List[string]]::new()
Push-Location -LiteralPath $PSScriptRoot
try {
 New-Item -ItemType Directory -Path 'build' -Force | Out-Null
 $results.Add('Actual source SHA256: ' + (Get-FileHash -LiteralPath '..\..\Core\Src\probe_air_chain.c').Hash)
 $results.Add('Run time: ' + (Get-Date -Format 'yyyy-MM-dd HH:mm:ss zzz'))
 $output = & $env:ComSpec /d /c (Join-Path $PSScriptRoot 'build_host.cmd') 2>&1
 $code = $LASTEXITCODE
 foreach ($line in $output) { $results.Add([string]$line); Write-Output $line }
 if ($code -ne 0) { throw "Compilation failed: $code" }
 foreach ($case in $cases) {
  $output = & '.\build\probe_air_host.exe' $case 2>&1
  $code = $LASTEXITCODE
  foreach ($line in $output) { $results.Add([string]$line); Write-Output $line }
  if ($code -ne 0) { throw "Scenario failed: $case" }
 }
 $summary = 'PASS: ' + $cases.Count + ' independent-process probe/Air bridge scenarios. UART and physical probe are mocked.'
 $results.Add($summary); Write-Output $summary
} finally {
 $results | Set-Content -LiteralPath (Join-Path $PSScriptRoot 'last_run.txt') -Encoding UTF8
 Pop-Location
}
