$ErrorActionPreference='Stop'
$cases=@('complete_chain','absent_probe','bad_probe_crc','absent_modem','wire_corruption','echo_without_end','end_without_echo','wire_rdy','cme_end','text_cme_end')
$results=[Collections.Generic.List[string]]::new()
Push-Location -LiteralPath $PSScriptRoot
try {
 New-Item -ItemType Directory -Path 'build' -Force | Out-Null
 foreach($name in @('rs485_probe_test.c','air780_at_test.c','probe_air_chain.c')) {
  $results.Add($name+' SHA256: '+(Get-FileHash -LiteralPath ('..\..\Core\Src\'+$name)).Hash)
 }
 $output=& $env:ComSpec /d /c (Join-Path $PSScriptRoot 'build_host.cmd') 2>&1
 $code=$LASTEXITCODE
 foreach($line in $output){$results.Add([string]$line);Write-Output $line}
 if($code -ne 0){throw "Compilation failed: $code"}
 foreach($case in $cases){
  $output=& '.\build\integration_host.exe' $case 2>&1
  $code=$LASTEXITCODE
  foreach($line in $output){$results.Add([string]$line);Write-Output $line}
  if($code -ne 0){throw "Scenario failed: $case"}
 }
 $summary='PASS: '+$cases.Count+' combined-source integration scenarios; physical hardware is not exercised.'
 $results.Add($summary);Write-Output $summary
} finally {
 $results | Set-Content -LiteralPath (Join-Path $PSScriptRoot 'last_run.txt') -Encoding UTF8
 Pop-Location
}
