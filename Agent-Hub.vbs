' Agent-Hub silent launcher: starts daemon if needed and opens default browser without a console window.
Set shell = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
root = fso.GetParentFolderName(WScript.ScriptFullName)
cmd = "cmd /c """ & root & "\agent-hub.cmd"" ui"
shell.Run cmd, 0, False
