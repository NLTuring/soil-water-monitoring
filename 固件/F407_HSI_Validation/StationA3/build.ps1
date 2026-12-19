# Reproducible ARMCC5 command-line build. Does not start uVision or flash hardware.
$ErrorActionPreference = 'Stop'
$stationRoot = $PSScriptRoot
$stationTools = 'C:\Keil_v5\ARM\ARMCC\bin'
$stationRelease = Join-Path $stationRoot 'Release'
$stationObjects = Join-Path $stationRoot 'Release\Obj'
$stationProject = Join-Path $stationRoot 'MDK-ARM\F407_Station_A3.uvprojx'
$stationMDK = Join-Path $stationRoot 'MDK-ARM'
[xml]$stationProjectXml = [IO.File]::ReadAllText($stationProject)
$stationTarget = $stationProjectXml.Project.Targets.Target
New-Item -ItemType Directory -Path $stationRelease,$stationObjects -Force | Out-Null
$stationOutput = $stationTarget.TargetOption.TargetCommonOption.OutputName
$stationLog = Join-Path $stationRelease ($stationOutput + '_build.log')
[IO.File]::WriteAllText($stationLog, "$stationOutput ARMCC5 command-line build`r`n", [Text.UTF8Encoding]::new($false))
function Invoke-StationBuildTool {
  param([string]$Tool, [string[]]$ToolArgs)
  $stationMessages = & (Join-Path $stationTools $Tool) @ToolArgs 2>&1
  $stationExit = $LASTEXITCODE
  foreach ($stationMessage in $stationMessages) {
    $stationText = $stationMessage.ToString()
    Add-Content -LiteralPath $stationLog -Value $stationText
    Write-Output $stationText
  }
  if ($stationExit -ne 0) { throw "$Tool failed with exit code $stationExit; see $stationLog" }
  if (($stationMessages | Out-String) -match '(?i)\bwarning\b') { throw "$Tool reported a warning; see $stationLog" }
}
Invoke-StationBuildTool 'armcc.exe' @('--vsn')
$stationControls = $stationTarget.TargetOption.TargetArmAds.Cads.VariousControls
$stationIncludes = @($stationControls.IncludePath.Split(';') | Where-Object { $_ } | ForEach-Object { [IO.Path]::GetFullPath((Join-Path $stationMDK $_)) })
$stationCompile = @('--cpu','Cortex-M4.fp.sp','--apcs=interwork','--c99','-g','-O1','--split_sections')
foreach ($stationMacro in $stationControls.Define.Split(',')) { if ($stationMacro.Trim()) { $stationCompile += @('-D',$stationMacro.Trim()) } }
foreach ($stationInclude in $stationIncludes) { $stationCompile += @('-I',$stationInclude) }
$stationSourceFiles = @(); $stationAssemblySources = @()
foreach ($stationFile in $stationTarget.Groups.Group.Files.File) {
  $stationPath = [IO.Path]::GetFullPath((Join-Path $stationMDK $stationFile.FilePath))
  if (-not (Test-Path -LiteralPath $stationPath -PathType Leaf)) { throw "Project source missing: $stationPath" }
  if ($stationFile.FileType -eq '1') { $stationSourceFiles += $stationPath }
  elseif ($stationFile.FileType -eq '2') { $stationAssemblySources += $stationPath }
  else { throw "Unsupported project file type: $stationPath" }
}
if (($stationSourceFiles | ForEach-Object { [IO.Path]::GetFileNameWithoutExtension($_) } | Sort-Object -Unique).Count -ne $stationSourceFiles.Count) { throw 'Source basenames must be unique for object output.' }
$stationScatter = [IO.Path]::GetFullPath((Join-Path $stationMDK $stationTarget.TargetOption.TargetArmAds.LDads.ScatterFile))
if (-not (Test-Path -LiteralPath $stationScatter -PathType Leaf)) { throw "Linker script missing: $stationScatter" }
$stationObjectFiles = @()
foreach ($stationSource in $stationSourceFiles) {
  $stationObject = Join-Path $stationObjects ([IO.Path]::GetFileNameWithoutExtension($stationSource) + '.o')
  Add-Content -LiteralPath $stationLog -Value ('Compiling ' + [IO.Path]::GetFileName($stationSource))
  Write-Output ('Compiling ' + [IO.Path]::GetFileName($stationSource))
  Invoke-StationBuildTool 'armcc.exe' ($stationCompile + @('-c',$stationSource,'-o',$stationObject))
  $stationObjectFiles += $stationObject
}
foreach ($stationAssembly in $stationAssemblySources) {
  $stationStartup = Join-Path $stationObjects ([IO.Path]::GetFileNameWithoutExtension($stationAssembly) + '.o')
  Invoke-StationBuildTool 'armasm.exe' @('--cpu','Cortex-M4.fp.sp','--apcs=interwork','-g',$stationAssembly,'-o',$stationStartup)
  $stationObjectFiles += $stationStartup
}
$stationAxf = Join-Path $stationRelease ($stationOutput + '.axf')
Invoke-StationBuildTool 'armlink.exe' (@('--cpu','Cortex-M4.fp.sp','--strict','--scatter',$stationScatter,'--map','--callgraph','--callgraph_file',(Join-Path $stationRelease ($stationOutput + '_stack.htm')),'--info=sizes','--list',(Join-Path $stationRelease ($stationOutput + '.map')),'-o',$stationAxf) + $stationObjectFiles)
Invoke-StationBuildTool 'fromelf.exe' @('--i32combined','--output',(Join-Path $stationRelease ($stationOutput + '.hex')),$stationAxf)
Get-Content -LiteralPath (Join-Path $stationRelease ($stationOutput + '.map')) | Select-String -Pattern 'Total RO  Size|Total RW  Size|Total ROM Size' | ForEach-Object { Add-Content -LiteralPath $stationLog -Value $_.Line }
Add-Content -LiteralPath $stationLog -Value '0 Error(s), 0 Warning(s).'
$stationHashPaths = @($stationProject, (Join-Path $stationMDK 'F407_Station_A3.uvoptx'), $stationScatter, $PSCommandPath, $stationAxf, (Join-Path $stationRelease ($stationOutput + '.hex'))) + $stationSourceFiles + $stationAssemblySources
foreach ($stationInclude in $stationIncludes) { $stationHashPaths += @(Get-ChildItem -LiteralPath $stationInclude -Filter '*.h' -Recurse -File | Select-Object -ExpandProperty FullName) }
$stationHashPaths += @('../Core/Src/gnss_g2.c','../StationA2/Src/station_log.c','..\Core\Src\air780_mqtt.c','..\..\F407_Camera_J2_Validation\Src\ov5640_profile.h','..\..\F407_Camera_J2_Validation\Src\jpeg_find.h','..\..\F407_Power_Validation\Src\power_test.h') | ForEach-Object { (Get-Item -LiteralPath (Join-Path $stationRoot $_)).FullName }
$stationManifest = foreach ($stationHashPath in ($stationHashPaths | Sort-Object -Unique)) {
  $stationHash = Get-FileHash -LiteralPath $stationHashPath -Algorithm SHA256
  $stationRelative = $stationHashPath.Substring((Get-Item (Join-Path $stationRoot '..\..')).FullName.Length + 1)
  $stationHash.Hash + '  ' + $stationRelative
}
[IO.File]::WriteAllLines((Join-Path $stationRelease ($stationOutput + '_SHA256SUMS.txt')), [string[]]$stationManifest, [Text.UTF8Encoding]::new($false))
Write-Output '0 Error(s), 0 Warning(s). No hardware was programmed.'
