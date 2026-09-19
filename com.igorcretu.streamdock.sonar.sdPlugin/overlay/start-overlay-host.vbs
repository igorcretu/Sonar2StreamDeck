' Launched via $websocket.openUrl() from plugin/index.js (a browser-like webview
' with no child_process access) — StreamDock itself ShellExecutes this file, same
' mechanism already used to launch SteelSeriesGGEZ.exe elsewhere in the plugin.
'
' A .vbs run through wscript.exe (the default handler) never shows any window at
' all, unlike a .bat file, which always flashes a visible cmd.exe console for a
' moment before it can run anything — that's what a .bat launcher here looked like.
Dim fso, shell, scriptDir
Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")
scriptDir = fso.GetParentFolderName(WScript.ScriptFullName)
shell.Run "powershell.exe -NoProfile -STA -WindowStyle Hidden -ExecutionPolicy Bypass -File """ & scriptDir & "\overlay-host.ps1""", 0, False
