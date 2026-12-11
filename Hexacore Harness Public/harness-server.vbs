' Ξεκινά τον server του harness κρυφά (χωρίς παράθυρο κονσόλας).
Set sh = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
sh.CurrentDirectory = fso.GetParentFolderName(WScript.ScriptFullName)
sh.Run "node src\server.js", 0, False
