# Reproducible ARMCC5 command-line build. Does not start uVision or flash hardware.
$ErrorActionPreference = 'Stop'
$camRoot = $PSScriptRoot
$camTools = 'C:\Keil_v5\ARM\ARMCC\bin'
$camRelease = Join-Path $camRoot 'Release'
$camObjects = Join-Path $camRoot 'MDK-ARM\Objects'
$camProject = Join-Path $camRoot 'MDK-ARM\F407_Camera_C3_Validation.uvprojx'
$camMDK = Join-Path $camRoot 'MDK-ARM'
[xml]$camProjectXml = [IO.File]::ReadAllText($camProject)
$camTarget = $camProjectXml.Project.Targets.Target
New-Item -ItemType Directory -Path $camRelease,$camObjects -Force | Out-Null
$camOutput = $camTarget.TargetOption.TargetCommonOption.OutputName
$camLog = Join-Path $camRelease ($camOutput + '_build.log')
[IO.File]::WriteAllText($camLog, "F407_Camera_C3_Validation $camOutput ARMCC5 command-line build`r`n", [Text.UTF8Encoding]::new($false))
function Invoke-CameraBuildTool {
  param([string]$Tool, [string[]]$ToolArgs)
  Add-Content -LiteralPath $camLog -Value (($Tool + ' ' + (($ToolArgs | ForEach-Object { '"' + $_ + '"' }) -join ' ')))
  $camMessages = & (Join-Path $camTools $Tool) @ToolArgs 2>&1
  $camExit = $LASTEXITCODE
  foreach ($camMessage in $camMessages) {
    $camText = $camMessage.ToString()
    Add-Content -LiteralPath $camLog -Value $camText
    Write-Output $camText
  }
  if ($camExit -ne 0) { throw "$Tool failed with exit code $camExit; see $camLog" }
  if (($camMessages | Out-String) -match '(?i)\bwarning\b') { throw "$Tool reported a warning; see $camLog" }
}
Invoke-CameraBuildTool 'armcc.exe' @('--vsn')
$camControls = $camTarget.TargetOption.TargetArmAds.Cads.VariousControls
$camIncludes = @($camControls.IncludePath.Split(';') | Where-Object { $_ } | ForEach-Object { [IO.Path]::GetFullPath((Join-Path $camMDK $_)) })
$camCompile = @('--cpu','Cortex-M4.fp.sp','--apcs=interwork','--c99','-g','-O1','--split_sections')
foreach ($camMacro in $camControls.Define.Split(',')) { if ($camMacro.Trim()) { $camCompile += @('-D',$camMacro.Trim()) } }
foreach ($camInclude in $camIncludes) { $camCompile += @('-I',$camInclude) }
$camSourceFiles = @(); $camAssemblySources = @()
foreach ($camFile in $camTarget.Groups.Group.Files.File) {
  $camPath = [IO.Path]::GetFullPath((Join-Path $camMDK $camFile.FilePath))
  if (-not (Test-Path -LiteralPath $camPath -PathType Leaf)) { throw "Project source missing: $camPath" }
  if ($camFile.FileType -eq '1') { $camSourceFiles += $camPath }
  elseif ($camFile.FileType -eq '2') { $camAssemblySources += $camPath }
  else { throw "Unsupported project file type: $camPath" }
}
if (($camSourceFiles | ForEach-Object { [IO.Path]::GetFileNameWithoutExtension($_) } | Sort-Object -Unique).Count -ne $camSourceFiles.Count) { throw 'Source basenames must be unique for object output.' }
$camScatter = [IO.Path]::GetFullPath((Join-Path $camMDK $camTarget.TargetOption.TargetArmAds.LDads.ScatterFile))
if (-not (Test-Path -LiteralPath $camScatter -PathType Leaf)) { throw "Linker script missing: $camScatter" }
$camObjectFiles = @()
foreach ($camSource in $camSourceFiles) {
  $camObject = Join-Path $camObjects ([IO.Path]::GetFileNameWithoutExtension($camSource) + '.o')
  Add-Content -LiteralPath $camLog -Value ('Compiling ' + [IO.Path]::GetFileName($camSource))
  Write-Output ('Compiling ' + [IO.Path]::GetFileName($camSource))
  Invoke-CameraBuildTool 'armcc.exe' ($camCompile + @('-c',$camSource,'-o',$camObject))
  $camObjectFiles += $camObject
}
foreach ($camAssembly in $camAssemblySources) {
  $camStartup = Join-Path $camObjects ([IO.Path]::GetFileNameWithoutExtension($camAssembly) + '.o')
  Invoke-CameraBuildTool 'armasm.exe' @('--cpu','Cortex-M4.fp.sp','--apcs=interwork','-g',$camAssembly,'-o',$camStartup)
  $camObjectFiles += $camStartup
}
$camAxf = Join-Path $camRelease ($camOutput + '.axf')
Invoke-CameraBuildTool 'armlink.exe' (@('--cpu','Cortex-M4.fp.sp','--strict','--scatter',$camScatter,'--map','--info=sizes','--list',(Join-Path $camRelease ($camOutput + '.map')),'-o',$camAxf) + $camObjectFiles)
Invoke-CameraBuildTool 'fromelf.exe' @('--i32combined','--output',(Join-Path $camRelease ($camOutput + '.hex')),$camAxf)
Get-Content -LiteralPath (Join-Path $camRelease ($camOutput + '.map')) | Select-String -Pattern 'Total RO  Size|Total RW  Size|Total ROM Size' | ForEach-Object { Add-Content -LiteralPath $camLog -Value $_.Line }
Add-Content -LiteralPath $camLog -Value '0 Error(s), 0 Warning(s).'
$camHashPaths = @($camProject, (Join-Path $camMDK 'F407_Camera_C3_Validation.uvoptx'), $camScatter, $PSCommandPath, $camAxf, (Join-Path $camRelease ($camOutput + '.hex'))) + $camSourceFiles + $camAssemblySources
foreach ($camInclude in $camIncludes) { $camHashPaths += @(Get-ChildItem -LiteralPath $camInclude -Filter '*.h' -Recurse -File | Select-Object -ExpandProperty FullName) }
$camManifest = foreach ($camHashPath in ($camHashPaths | Sort-Object -Unique)) {
  $camHash = Get-FileHash -LiteralPath $camHashPath -Algorithm SHA256
  $camRelative = $camHashPath.Substring($camRoot.Length + 1)
  $camHash.Hash + '  ' + $camRelative
}
[IO.File]::WriteAllLines((Join-Path $camRelease ($camOutput + '_SHA256SUMS.txt')), [string[]]$camManifest, [Text.UTF8Encoding]::new($false))
Write-Output '0 Error(s), 0 Warning(s). No hardware was programmed.'
