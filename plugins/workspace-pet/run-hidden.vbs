' run-hidden.vbs - launch a command with its console window hidden.
' Usage: wscript.exe //nologo run-hidden.vbs <exe> [args...]
' Each argument containing spaces is quoted; embedded quotes are doubled.
Option Explicit
Dim sh, cmd, i, a
Set sh = CreateObject("WScript.Shell")
cmd = ""
For i = 0 To WScript.Arguments.Count - 1
  a = WScript.Arguments(i)
  If InStr(a, " ") > 0 Or InStr(a, """") > 0 Then
    a = """" & Replace(a, """", """""") & """"
  End If
  If i > 0 Then cmd = cmd & " "
  cmd = cmd & a
Next
If Len(cmd) > 0 Then sh.Run cmd, 0, False
