param([switch]$NoLog)
$ErrorActionPreference = 'Stop'
$mpub = @('probe_json_100','hello_stage_b','fragmented_urcs','echo_always','from_r7_flight_mode',
 'radio_stuck_off','no_sim','no_sim_numeric','sim_pin','sim_busy_then_ready','register_slow',
 'register_denied','roaming','tcp_fail_backoff','tcp_silent','connack_error','connack_silent',
 'suback_silent','puback_lost','puback_late','stale_puback','link_closed','pdp_deact',
 'session_lost_silently','modem_restart','mqtt_wedged','mqtt_wedged_reset_ok_lost','mqtt_wedged_reset_refused','slow_boot','mcu_reset_session_kept','downlinks',
 'msub_hazards','uart_faults','tx_never_completes','ore_during_connect','slow_reply_within_timeout',
 'late_reply_drained','log_queue_full','uart4_init_failed','keys','probe_absent','probe_crc',
 'probe_unplugged_window','recent_good_then_timeout','recent_good_then_crc','false_puback','missing_version','tick_wrap')
$mpubex = @('mpubex_ok','mpubex_probe_unsupported','mpubex_refused','mpubex_prompt_lost',
 'mpubex_silent','mpubex_closed')
$g2 = @('g2_offline_fix','g2_fix_validity','g2_no_fix','g2_gnss_error',
 'g2_lost_receipt','g2_early_ack','g2_reset_pending','g2_reset_search_timeout','g2_poweroff_retry',
 'g2_first_fix_late','g2_sparse','g2_insufficient','g2_boundary','g2_series_link_loss',
 'g2_poweroff_already_off','g2_poweroff_unknown','g2_poweroff_exhausted')
$results = [Collections.Generic.List[string]]::new()
Push-Location -LiteralPath $PSScriptRoot
try {
 New-Item -ItemType Directory -Path 'build' -Force | Out-Null
 foreach ($name in @('air780_mqtt.c','cloud_report.c','rs485_probe_test.c','gnss_g2.c')) {
  $results.Add($name + ' SHA256: ' + (Get-FileHash -LiteralPath ('..\..\Core\Src\' + $name)).Hash)
 }
 foreach ($name in @('air780_mqtt.h','cloud_report.h','app_config.h','gnss_g2.h')) {
  $results.Add($name + ' SHA256: ' + (Get-FileHash -LiteralPath ('..\..\Core\Inc\' + $name)).Hash)
 }
 $results.Add('Run time: ' + (Get-Date -Format 'yyyy-MM-dd HH:mm:ss zzz'))
 $output = & $env:ComSpec /d /c (Join-Path $PSScriptRoot 'build_host.cmd') 2>&1
 $code = $LASTEXITCODE
 foreach ($line in $output) { $results.Add([string]$line); Write-Output $line }
 if ($code -ne 0) { throw "Compilation failed: $code" }
 $runs = @()
 foreach ($case in $mpub) { $runs += ,@('.\build\cloud_host.exe', $case) }
 foreach ($case in $mpubex) { $runs += ,@('.\build\cloud_host_mpubex.exe', $case) }
 foreach ($case in $g2) { $runs += ,@('.\build\cloud_host_g2.exe', $case) }
 foreach ($run in $runs) {
  $output = & $run[0] $run[1] 2>&1
  $code = $LASTEXITCODE
  foreach ($line in $output) { $results.Add([string]$line); Write-Output $line }
  if ($code -ne 0) { throw ("Scenario failed: " + $run[1]) }
 }
 $summary = 'PASS: ' + $runs.Count + ' independent-process scenarios (' + $mpub.Count + ' AT+MPUB build, ' +
  $mpubex.Count + ' AT+MPUBEX build, ' + $g2.Count + ' production G2 build). Simulated module, broker and probe; no hardware or real network.'
 $results.Add($summary); Write-Output $summary
} finally {
 if (!$NoLog) { $results | Set-Content -LiteralPath (Join-Path $PSScriptRoot 'last_run.txt') -Encoding UTF8 }
 Pop-Location
}
