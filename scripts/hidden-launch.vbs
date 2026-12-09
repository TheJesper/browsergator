' Windows-only helper: run a Node launcher script with NO console window.
'
' Task Scheduler runs node.exe (a console app) which can flash a black window at
' logon even with the task's Hidden flag set. wscript.exe launches processes with
' a true hidden window, so routing through this wrapper removes the flicker.
'
' Usage (from Task Scheduler action):
'   Program : wscript.exe
'   Args    : "<system-disk>\Browsergator\hidden-launch.vbs" "<repo>\scripts\<launcher>.mjs" [extra args]
'
' Arg 0 = absolute path to the .mjs launcher. Args 1..n = passed through to node.

Option Explicit

Dim shell, fso, args, i
Set shell = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
Set args = WScript.Arguments

If args.Count < 1 Then
  WScript.Quit 2
End If

' Resolve the node executable: prefer PATH, so nvm4w / fnm / winget all work.
Dim nodeCmd
nodeCmd = "node"
If shell.Environment("PROCESS")("BROWSER_GATEWAY_LOG_DIR") = "" Then shell.Environment("PROCESS")("BROWSER_GATEWAY_LOG_DIR") = shell.ExpandEnvironmentStrings("%LOCALAPPDATA%") & "\Browsergator\logs"

' Install THIS wrapper on the system disk; the checkout volume can mount later.
Dim attempt
For attempt = 1 To 180
  If fso.FileExists(args(0)) Then Exit For
  WScript.Sleep 5000
Next
If Not fso.FileExists(args(0)) Then WScript.Quit 3
If shell.Environment("PROCESS")("BROWSERGATOR_NODE") <> "" Then nodeCmd = shell.Environment("PROCESS")("BROWSERGATOR_NODE")

' Build a quoted command line: node "<launcher>" <passthrough args...>
Dim cmd
cmd = """" & nodeCmd & """"
For i = 0 To args.Count - 1
  cmd = cmd & " """ & args(i) & """"
Next

' Wait so the scheduler sees the actual launcher exit code.
WScript.Quit shell.Run(cmd, 0, True)
