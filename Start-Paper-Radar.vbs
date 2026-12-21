Option Explicit
Dim fso, shell, root, psScript, venvPyw, extraArgs, i, cmd, windowStyle
Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")
root = fso.GetParentFolderName(WScript.ScriptFullName)
psScript = root & "\local\windows\console.ps1"
venvPyw = root & "\.venv\Scripts\pythonw.exe"
extraArgs = ""
For i = 0 To WScript.Arguments.Count - 1
    extraArgs = extraArgs & " " & """" & Replace(WScript.Arguments(i), """", """""") & """"
Next
If fso.FileExists(venvPyw) Then
    cmd = "powershell.exe -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File """ & psScript & """ -Start -Hidden" & extraArgs
    windowStyle = 0
Else
    cmd = "powershell.exe -NoProfile -ExecutionPolicy Bypass -File """ & psScript & """ -Start" & extraArgs
    windowStyle = 1
End If
shell.Run cmd, windowStyle, False
