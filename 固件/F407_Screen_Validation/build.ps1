$ErrorActionPreference = 'Stop'
$screenRoot = $PSScriptRoot
$screenProject = Join-Path $screenRoot 'MDK-ARM\F407_Screen_Validation.uvprojx'
$screenLog = Join-Path $screenRoot 'Release\build_S2.log'
$screenKeil = 'C:\Keil_v5\UV4\UV4.exe'
if (-not (Test-Path -LiteralPath $screenKeil)) { throw 'Keil UV4.exe was not found. Update screenKeil in this script.' }
$screenProcess = Start-Process -FilePath $screenKeil -ArgumentList @('-r', ('"' + $screenProject + '"'), '-j0', '-o', ('"' + $screenLog + '"')) -WindowStyle Hidden -PassThru -Wait
Get-Content -LiteralPath $screenLog
if ($screenProcess.ExitCode -ne 0) { throw ('Keil build exit code: ' + $screenProcess.ExitCode) }
if (-not (Select-String -LiteralPath $screenLog -SimpleMatch '0 Error(s), 0 Warning(s).')) { throw 'Build did not report zero errors and warnings.' }
$screenOutput = Join-Path $screenRoot 'MDK-ARM\F407_Screen_Validation\F407_Screen_Validation'
Copy-Item -LiteralPath ($screenOutput + '.hex') -Destination (Join-Path $screenRoot 'Release\F407_Screen_Validation_S2.hex')
Copy-Item -LiteralPath ($screenOutput + '.axf') -Destination (Join-Path $screenRoot 'Release\F407_Screen_Validation_S2.axf')
Write-Output 'Built and copied S2 HEX/AXF. No hardware was programmed. S1 release remains unchanged.'
