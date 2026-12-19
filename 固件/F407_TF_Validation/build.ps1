# Reproducible ARMCC5 command-line build. Does not start uVision or flash hardware.
$ErrorActionPreference = 'Stop'
$tfRoot = $PSScriptRoot
$tfTools = 'C:\Keil_v5\ARM\ARMCC\bin'
$tfRelease = Join-Path $tfRoot 'Release'
$tfObjects = Join-Path $tfRoot 'MDK-ARM\Objects'
$tfProject = Join-Path $tfRoot 'MDK-ARM\F407_TF_Validation.uvprojx'
$tfMDK = Join-Path $tfRoot 'MDK-ARM'
[xml]$tfProjectXml = [IO.File]::ReadAllText($tfProject)
$tfTarget = $tfProjectXml.Project.Targets.Target
New-Item -ItemType Directory -Path $tfRelease,$tfObjects -Force | Out-Null
$tfOutput = $tfTarget.TargetOption.TargetCommonOption.OutputName
$tfLog = Join-Path $tfRelease ($tfOutput + '_build.log')
[IO.File]::WriteAllText($tfLog, "F407_TF_Validation $tfOutput ARMCC5 command-line build`r`n", [Text.UTF8Encoding]::new($false))
function Invoke-TFBuildTool {
  param([string]$Tool, [string[]]$ToolArgs)
  $tfMessages = & (Join-Path $tfTools $Tool) @ToolArgs 2>&1
  $tfExit = $LASTEXITCODE
  foreach ($tfMessage in $tfMessages) {
    $tfText = $tfMessage.ToString()
    Add-Content -LiteralPath $tfLog -Value $tfText
    Write-Output $tfText
  }
  if ($tfExit -ne 0) { throw "$Tool failed with exit code $tfExit; see $tfLog" }
  if (($tfMessages | Out-String) -match '(?i)\bwarning\b') { throw "$Tool reported a warning; see $tfLog" }
}
Invoke-TFBuildTool 'armcc.exe' @('--vsn')
$tfControls = $tfTarget.TargetOption.TargetArmAds.Cads.VariousControls
$tfIncludes = @($tfControls.IncludePath.Split(';') | Where-Object { $_ } | ForEach-Object { [IO.Path]::GetFullPath((Join-Path $tfMDK $_)) })
$tfCompile = @('--cpu','Cortex-M4.fp.sp','--apcs=interwork','--c99','-g','-O1','--split_sections')
foreach ($tfMacro in $tfControls.Define.Split(',')) { if ($tfMacro.Trim()) { $tfCompile += @('-D',$tfMacro.Trim()) } }
foreach ($tfInclude in $tfIncludes) { $tfCompile += @('-I',$tfInclude) }
$tfSourceFiles = @(); $tfAssemblySources = @()
foreach ($tfFile in $tfTarget.Groups.Group.Files.File) {
  $tfPath = [IO.Path]::GetFullPath((Join-Path $tfMDK $tfFile.FilePath))
  if (-not (Test-Path -LiteralPath $tfPath -PathType Leaf)) { throw "Project source missing: $tfPath" }
  if ($tfFile.FileType -eq '1') { $tfSourceFiles += $tfPath }
  elseif ($tfFile.FileType -eq '2') { $tfAssemblySources += $tfPath }
  else { throw "Unsupported project file type: $tfPath" }
}
if (($tfSourceFiles | ForEach-Object { [IO.Path]::GetFileNameWithoutExtension($_) } | Sort-Object -Unique).Count -ne $tfSourceFiles.Count) { throw 'Source basenames must be unique for object output.' }
$tfScatter = [IO.Path]::GetFullPath((Join-Path $tfMDK $tfTarget.TargetOption.TargetArmAds.LDads.ScatterFile))
if (-not (Test-Path -LiteralPath $tfScatter -PathType Leaf)) { throw "Linker script missing: $tfScatter" }
$tfObjectFiles = @()
foreach ($tfSource in $tfSourceFiles) {
  $tfObject = Join-Path $tfObjects ([IO.Path]::GetFileNameWithoutExtension($tfSource) + '.o')
  Add-Content -LiteralPath $tfLog -Value ('Compiling ' + [IO.Path]::GetFileName($tfSource))
  Write-Output ('Compiling ' + [IO.Path]::GetFileName($tfSource))
  Invoke-TFBuildTool 'armcc.exe' ($tfCompile + @('-c',$tfSource,'-o',$tfObject))
  $tfObjectFiles += $tfObject
}
foreach ($tfAssembly in $tfAssemblySources) {
  $tfStartup = Join-Path $tfObjects ([IO.Path]::GetFileNameWithoutExtension($tfAssembly) + '.o')
  Invoke-TFBuildTool 'armasm.exe' @('--cpu','Cortex-M4.fp.sp','--apcs=interwork','-g',$tfAssembly,'-o',$tfStartup)
  $tfObjectFiles += $tfStartup
}
$tfAxf = Join-Path $tfRelease ($tfOutput + '.axf')
Invoke-TFBuildTool 'armlink.exe' (@('--cpu','Cortex-M4.fp.sp','--strict','--scatter',$tfScatter,'--map','--info=sizes','--list',(Join-Path $tfRelease ($tfOutput + '.map')),'-o',$tfAxf) + $tfObjectFiles)
Invoke-TFBuildTool 'fromelf.exe' @('--i32combined','--output',(Join-Path $tfRelease ($tfOutput + '.hex')),$tfAxf)
Get-Content -LiteralPath (Join-Path $tfRelease ($tfOutput + '.map')) | Select-String -Pattern 'Total RO  Size|Total RW  Size|Total ROM Size' | ForEach-Object { Add-Content -LiteralPath $tfLog -Value $_.Line }
Add-Content -LiteralPath $tfLog -Value '0 Error(s), 0 Warning(s).'
$tfHashPaths = @($tfProject, (Join-Path $tfMDK 'F407_TF_Validation.uvoptx'), $tfScatter, $PSCommandPath, $tfAxf, (Join-Path $tfRelease ($tfOutput + '.hex'))) + $tfSourceFiles + $tfAssemblySources
foreach ($tfInclude in $tfIncludes) { $tfHashPaths += @(Get-ChildItem -LiteralPath $tfInclude -Filter '*.h' -Recurse -File | Select-Object -ExpandProperty FullName) }
$tfManifest = foreach ($tfHashPath in ($tfHashPaths | Sort-Object -Unique)) {
  $tfHash = Get-FileHash -LiteralPath $tfHashPath -Algorithm SHA256
  $tfRelative = $tfHashPath.Substring($tfRoot.Length + 1)
  $tfHash.Hash + '  ' + $tfRelative
}
[IO.File]::WriteAllLines((Join-Path $tfRelease ($tfOutput + '_SHA256SUMS.txt')), [string[]]$tfManifest, [Text.UTF8Encoding]::new($false))
Write-Output '0 Error(s), 0 Warning(s). No hardware was programmed.'
