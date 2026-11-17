# Battery host for the Sonar StreamDock plugin. Compiles HidBattery.cs and serves device battery
# levels on http://127.0.0.1:58472/battery for plugin/index.js (see that file for the protocol).
# Started lazily by the plugin through start-battery-host.vbs (no admin rights needed); it exits on
# its own once StreamDock is no longer running.
#
#   -Port         HTTP port (must match BATTERY_PORT in plugin/index.js)
#   -PollSeconds  how often the devices are queried
#   -NoWatchdog   keep running without StreamDock (for manual testing)

param(
    [int]$Port = 58472,
    [int]$PollSeconds = 30,
    [switch]$NoWatchdog
)

$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition (Get-Content -LiteralPath (Join-Path $PSScriptRoot 'HidBattery.cs') -Raw -Encoding UTF8)
exit ([SonarBattery.Service]::Run($Port, $PollSeconds, -not $NoWatchdog))
