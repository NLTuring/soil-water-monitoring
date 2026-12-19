# Close other serial terminals first. Does not flash the MCU or edit files.
[CmdletBinding()]
param(
    [ValidatePattern('^COM[1-9][0-9]*$')][string]$Port,
    [switch]$Preview
)
$ErrorActionPreference = 'Stop'
$invariant = [Globalization.CultureInfo]::InvariantCulture
function Get-StationTimeCommand {
    return 'TIME ' + [datetime]::UtcNow.AddHours(8).ToString('yyyyMMddHHmmss', $invariant)
}
function Read-StationStatus {
    param($Connection)
    $timer = [Diagnostics.Stopwatch]::StartNew()
    while ($timer.ElapsedMilliseconds -lt 6000) {
        try { $line = $Connection.ReadLine().Trim() }
        catch [System.TimeoutException] { continue }
        if ($line -match '^\[STATUS\] boot=[0-9A-F]{8} time=.{19} (RTC|SOFT|UNSET) tf=.+ saved=\d+ queued=\d+ dropped=\d+ missed=\d+ skip=\d+$') {
            return $line
        }
    }
    throw 'A1 did not return status. Check firmware, 115200 8N1, TX/RX and ground.'
}
if ($Preview) { Get-StationTimeCommand; return }
if (-not $Port) {
    Write-Output ('Available: ' + ([IO.Ports.SerialPort]::GetPortNames() -join ', '))
    throw 'Provide the CH340 port with -Port COMx.'
}
$serial = [IO.Ports.SerialPort]::new($Port,115200,[IO.Ports.Parity]::None,8,[IO.Ports.StopBits]::One)
$serial.ReadTimeout = 500
$serial.WriteTimeout = 1000
try {
    $serial.Open()
    $serial.DiscardInBuffer()
    $serial.Write([string]::Concat([char]13, 'S', [char]13))
    $before = Read-StationStatus $serial
    Write-Output $before
    $serial.Write((Get-StationTimeCommand) + [char]13)
    Start-Sleep -Milliseconds 750
    $serial.DiscardInBuffer()
    $serial.Write('S' + [char]13)
    $after = Read-StationStatus $serial
    Write-Output $after
    if ($after -notmatch ' time=(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d) (RTC|SOFT) ') {
        throw 'Clock not set.'
    }
    $actual = [datetime]::ParseExact($Matches[1], 'yyyy-MM-dd HH:mm:ss', $invariant)
    if ([Math]::Abs(([datetime]::UtcNow.AddHours(8) - $actual).TotalSeconds) -gt 3) {
        throw 'Readback differs by over 3 seconds. Check the PC clock and try again.'
    }
    if ($Matches[2] -eq 'SOFT') { Write-Warning 'Software clock only. Synchronize again after reset.' }
    Write-Output 'Clock readback OK (Beijing UTC+8).'
} finally {
    $serial.Dispose()
}
