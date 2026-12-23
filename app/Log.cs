using System;
using System.IO;

namespace Nottee;

// Plain text logs in the app's own folder. A file that passes 1 MB is kept
// once as ".1" and started again.
public sealed class Log
{
    private readonly string _file;
    private readonly object _lock = new();

    public Log(string dir, string name)
    {
        _file = Path.Combine(dir, name);
        try { Directory.CreateDirectory(dir); } catch { }
    }

    public string File => _file;

    public void Write(string line)
    {
        lock (_lock)
        {
            try
            {
                var info = new FileInfo(_file);
                if (info.Exists && info.Length > 1_000_000) System.IO.File.Move(_file, _file + ".1", true);
                System.IO.File.AppendAllText(_file, DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss.fff") + " " + line + Environment.NewLine);
            }
            catch { /* a log that cannot be written must not stop the app */ }
        }
    }
}
