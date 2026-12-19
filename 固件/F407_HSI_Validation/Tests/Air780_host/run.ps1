$ErrorActionPreference = 'Stop'
$cases = @('full_no_sim','full_sim_ready','sim_pin_not_submitted','sim_other_error_separate',
 'split_response','echo_and_noise_not_ok','missing_ati_payload','missing_cgmr_payload',
 'timeout_retry_limit','late_reply_rejected','stale_ok_between_commands','ring_overflow',
 'line_overflow','uart_error_rejected','error_rearm_deferred','tx_error',
 'tx_completion_watchdog','rearm_failure','rdy_restarts_handshake','tick_wrap',
 'poll_tick_before_irq','uart_init_failure','other_uart_callbacks_ignored','manual_controls',
 'echo_exact_roundtrip','echo_fragmented_roundtrip','echo_numeric_cme_terminal','echo_text_cme_terminal','echo_missing_data','echo_mutated_data','echo_old_sequence_rejected','echo_ok_only_rejected','echo_echo_plus_ok_rejected','echo_without_terminal_times_out','echo_nonterminal_error_ignored','echo_empty_cme_rejected','echo_malformed_cme_rejected','echo_late_reply_rejected','echo_ring_overflow_rejected','echo_uart_fault_rejected','echo_line_overflow_rejected','echo_rearm_gap_fault_rejected','echo_tx_error_rejected','echo_tx_watchdog_rejected','echo_receives_before_tx_complete','echo_restore_ack_before_tx_complete','echo_restore_tx_watchdog_rejected','echo_restore_failure_rejected','echo_rdy_failure_preserved','echo_manual_busy_and_mailbox','echo_input_guards','echo_maximum_line_roundtrip','echo_not_ready_busy',
 'echo_rdy_during_busy_tx','echo_gap_uart_fault_rejected','echo_nontext_rejected','echo_result_survives_later_restart','echo_repeat_new_token','echo_cme_without_data_rejected')
$results = [Collections.Generic.List[string]]::new()
Push-Location -LiteralPath $PSScriptRoot
try {
 New-Item -ItemType Directory -Path 'build' -Force | Out-Null
 $results.Add('Actual source SHA256: ' + (Get-FileHash -LiteralPath '..\..\Core\Src\air780_at_test.c').Hash)
 $results.Add('Run time: ' + (Get-Date -Format 'yyyy-MM-dd HH:mm:ss zzz'))
 $output = & $env:ComSpec /d /c (Join-Path $PSScriptRoot 'build_host.cmd') 2>&1
 $code=$LASTEXITCODE
 foreach($line in $output){$results.Add([string]$line);Write-Output $line}
 if($code -ne 0){throw "Compilation failed: $code"}
 foreach($case in $cases){
  $output = & '.\build\air780_host.exe' $case 2>&1
  $code=$LASTEXITCODE
  foreach($line in $output){$results.Add([string]$line);Write-Output $line}
  if($code -ne 0){throw "Scenario failed: $case"}
 }
 $summary='PASS: '+$cases.Count+' independent-process host scenarios. Hardware and network not exercised.'
 $results.Add($summary);Write-Output $summary
} finally {
 $results | Set-Content -LiteralPath (Join-Path $PSScriptRoot 'last_run.txt') -Encoding UTF8
 Pop-Location
}
