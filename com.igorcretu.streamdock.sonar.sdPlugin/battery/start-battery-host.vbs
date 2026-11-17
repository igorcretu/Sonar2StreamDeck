' Launched via $websocket.openUrl() from plugin/index.js (a browser-like webview with no
' child_process access) — StreamDock itself ShellExecutes this file, same mechanism as
' overlay/start-overlay-host.vbs. wscript.exe never shows a window; the host is single-instance
' (named mutex) so launching it while it already runs is harmless.
Dim fso, shell, scriptDir
Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")
scriptDir = fso.GetParentFolderName(WScript.ScriptFullName)
shell.Run "powershell.exe -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File """ & scriptDir & "\battery-host.ps1""", 0, False
