# Rebuild the Keil target with ARMCC5. No debugger connection or Flash writes.
param([ValidateSet('P1','P2')][string]$Version = 'P1')
$ErrorActionPreference = 'Stop'
$compiler = 'C:\Keil_v5\ARM\ARMCC\bin'
$mdk = Join-Path $PSScriptRoot 'MDK-ARM'
$projectName = if ($Version -eq 'P2') { 'F407_Power_P2' } else { 'F407_Power_Validation' }
$project = Join-Path $mdk ($projectName + '.uvprojx')
$options = Join-Path $mdk ($projectName + '.uvoptx')
$target = ([xml][IO.File]::ReadAllText($project)).Project.Targets.Target
$debug = ([xml][IO.File]::ReadAllText($options)).ProjectOpt.Target.TargetOption
$flash = $target.TargetOption.Utilities
$stlink = 'STLink\ST-LINKIII-KEIL_SWO.dll'
if ($flash.Flash2 -ne $stlink -or $flash.Flash1.UseTargetDll -ne '1' -or
    $debug.DebugOpt.pMon -ne $stlink -or $debug.DebugOpt.uTrg -ne '1' -or
    $debug.TargetDriverDllRegistry.SetRegEntry.Name -notmatch 'STM32F4xx_512.FLM') {
    throw 'Check ST-Link and the STM32F407VE Flash algorithm.'
}
$release = Join-Path $PSScriptRoot 'Release'
$output = Join-Path $release $target.TargetOption.TargetCommonOption.OutputName
$objects = Join-Path $mdk ('Objects_' + $Version)
New-Item -ItemType Directory -Force -Path $release,$objects | Out-Null
$log = $output + '_build.log'
Set-Content -LiteralPath $log -Value "F407 Power $Version ARMCC5 - ST-Link debug and Flash checked."

function Invoke-PowerCompiler {
    param([string]$Tool, [string[]]$Arguments)
    $messages = & (Join-Path $compiler $Tool) @Arguments 2>&1
    $result = $LASTEXITCODE
    if ($messages) {
        $messages | Tee-Object -FilePath $log -Append | Out-Host
    }
    if ($result -ne 0 -or ($messages -match '\bwarning\b')) {
        throw "$Tool failed or reported a warning. See $log"
    }
}

Push-Location -LiteralPath $mdk
try {
    $ads = $target.TargetOption.TargetArmAds
    $controls = $ads.Cads.VariousControls
    $cpu = @('--cpu', 'Cortex-M4.fp.sp')
    $compile = $cpu + @('--apcs=interwork', '--c99', '-g', '-O1', '--split_sections')
    foreach ($define in $controls.Define.Split(',')) { $compile += @('-D', $define) }
    foreach ($dir in $controls.IncludePath.Split(';')) { $compile += @('-I', $dir) }
    $linked = @()
    Invoke-PowerCompiler 'armcc.exe' @('--vsn')
    foreach ($file in $target.Groups.Group.Files.File) {
        $source = $file.FilePath
        $objFile = Join-Path $objects ([IO.Path]::GetFileNameWithoutExtension($source) + '.o')
        if ($objFile -in $linked) { throw "Duplicate object: $objFile" }
        if ($file.FileType -eq '2') {
            Invoke-PowerCompiler 'armasm.exe' ($cpu + @('--apcs=interwork', '-g', $source, '-o', $objFile))
        } elseif ($file.FileType -eq '1') {
            Invoke-PowerCompiler 'armcc.exe' ($compile + @('-c', $source, '-o', $objFile))
        } else { throw "Unhandled source type for $source" }
        $linked += $objFile
    }
    $link = $cpu + @('--strict', '--scatter', $ads.LDads.ScatterFile, '--map', '--info=sizes',
                     '--list', ($output + '.map'), '-o', ($output + '.axf'))
    Invoke-PowerCompiler 'armlink.exe' ($link + $linked)
    Invoke-PowerCompiler 'fromelf.exe' @('--i32combined', '--output', ($output + '.hex'), ($output + '.axf'))
    Add-Content -LiteralPath $log -Value '0 Error(s), 0 Warning(s).'
    Get-FileHash -LiteralPath ($output + '.hex')
} finally {
    Pop-Location
}
