using System;
using System.IO;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace Nottee;

// Where things are: the nottee folder (the one holding server\index.js), the
// hub's port, Node, and the app's own folder for logs and the window's cache.
public sealed class Paths
{
    public string Root = "";
    public string Node = "";
    public int Port = 4317;
    public string StateDir = "";
    public string Problem = "";

    public string BaseUrl => $"http://127.0.0.1:{Port}";

    // The hub answers only to who holds its key: a file it keeps where only
    // this Windows user can read it. The same rule as in server\index.js
    // ("the hub's key"): NOTTEE_KEY_FILE, or next to the settings file of a
    // test (NOTTEE_CONFIG), or %LOCALAPPDATA%\nottee\hub-<port>.key.
    public string KeyFile
    {
        get
        {
            if (Environment.GetEnvironmentVariable("NOTTEE_KEY_FILE") is { Length: > 0 } named) return named;
            if (Environment.GetEnvironmentVariable("NOTTEE_CONFIG") is { Length: > 0 } config)
                return Path.Combine(Path.GetDirectoryName(Path.GetFullPath(config)) ?? "", "hub.key");
            return Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "nottee", $"hub-{Port}.key");
        }
    }

    // "" while the hub has not written it yet.
    public string ReadKey()
    {
        try
        {
            var key = File.ReadAllText(KeyFile).Trim();
            return Regex.IsMatch(key, "^[0-9a-f]{64}$") ? key : "";
        }
        catch { return ""; }
    }
    public string LogDir => Path.Combine(StateDir, "logs");

    public static Paths Find()
    {
        var paths = new Paths();
        paths.Root = FindRoot();
        Store.Prepare(paths.Root);
        paths.StateDir = Environment.GetEnvironmentVariable("NOTTEE_APP_STATE_DIR") is { Length: > 0 } state
            ? state
            : Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "nottee");

        if (paths.Root == "") paths.Problem = "The nottee folder was not found. The app must stay inside the nottee folder, or NOTTEE_HOME must point to that folder.";

        paths.Port = ReadPort(paths.Root);
        Store.PrepareKey(paths.StateDir, paths.Port);

        paths.Node = FindNode(paths.Root);
        if (paths.Node == "" && paths.Problem == "") paths.Problem = "Node.js was not found. Install Node.js 20 or newer from https://nodejs.org and start nottee again.";
        return paths;
    }

    private static string FindRoot()
    {
        var home = Environment.GetEnvironmentVariable("NOTTEE_HOME");
        if (!string.IsNullOrEmpty(home) && File.Exists(Path.Combine(home, "server", "index.js"))) return Path.GetFullPath(home);
        var dir = new DirectoryInfo(AppContext.BaseDirectory);
        while (dir != null)
        {
            if (File.Exists(Path.Combine(dir.FullName, "server", "index.js"))) return dir.FullName;
            dir = dir.Parent;
        }
        return "";
    }

    // The same order the hub uses: NOTTEE_PORT, then "port" in the settings
    // file, then 4317. Only the port is read from the settings file.
    private static int ReadPort(string root)
    {
        if (int.TryParse(Environment.GetEnvironmentVariable("NOTTEE_PORT"), out var fromEnv) && fromEnv > 0) return fromEnv;
        var config = Environment.GetEnvironmentVariable("NOTTEE_CONFIG");
        if (string.IsNullOrEmpty(config) && root != "") config = Path.Combine(Home(root), "nottee.config.json");
        try
        {
            if (!string.IsNullOrEmpty(config) && File.Exists(config))
            {
                using var doc = JsonDocument.Parse(File.ReadAllText(config));
                if (doc.RootElement.TryGetProperty("port", out var port) && port.TryGetInt32(out var value) && value > 0) return value;
            }
        }
        catch { /* an unreadable settings file: the hub reports it, use the default here */ }
        return 4317;
    }

    // The folder with the settings file and the data folder: the nottee folder,
    // unless the installer left "nottee.home" in it. The hub (server\config.js),
    // the engine (common.py, preflight.py) and the installer read the same
    // file, and all of them must read it by the same rule:
    //   1. The file is UTF-8; a byte order mark at its start is skipped.
    //      Bytes that are not UTF-8 make the file count as absent.
    //   2. It is split into lines at line feeds. Spaces, tabs and carriage
    //      returns are cut from both ends of each line. The first line that
    //      is not empty is the folder; later lines are ignored.
    //   3. The folder must be a full Windows path: a drive letter, a colon
    //      and a slash or backslash ("D:\x", "D:/x"), or "\\server\share".
    //      It must hold no character below U+0020.
    //   4. Anything else (no such file, unreadable, no line, "D:x", "\x",
    //      "x\y") counts as absent: the nottee folder itself is used.
    // Before all of that comes NOTTEE_USER_HOME, a full path by rule 3: the
    // edition from the Microsoft Store sets it (Store.cs).
    public static string Home(string root)
    {
        if (Environment.GetEnvironmentVariable("NOTTEE_USER_HOME") is { Length: > 0 } given && FullPath.IsMatch(given)) return Path.GetFullPath(given);
        try
        {
            var marker = Path.Combine(root, "nottee.home");
            if (!File.Exists(marker)) return root;
            var bytes = File.ReadAllBytes(marker);
            var skip = bytes.Length >= 3 && bytes[0] == 0xEF && bytes[1] == 0xBB && bytes[2] == 0xBF ? 3 : 0;
            // Strict: bytes that are not UTF-8 throw here.
            var text = new UTF8Encoding(false, true).GetString(bytes, skip, bytes.Length - skip);
            foreach (var raw in text.Split('\n'))
            {
                var line = raw.Trim(' ', '\t', '\r');
                if (line == "") continue;
                if (!FullPath.IsMatch(line)) return root;
                foreach (var c in line) if (c < ' ') return root;
                return Path.GetFullPath(line);
            }
        }
        catch { /* unreadable, not UTF-8 or not a path: as if the file were absent */ }
        return root;
    }

    private static readonly Regex FullPath = new(@"^([A-Za-z]:[\\/]|\\\\[^\\/?.][^\\/]*\\[^\\/])", RegexOptions.CultureInvariant);

    // nottee runs on the PC's own Node.js (the installer's page "Programs
    // nottee needs" sees to it). The edition from the Store brings its own.
    private static string FindNode(string root)
    {
        var own = Path.Combine(root, "node", "node.exe");
        if (Store.Active && File.Exists(own)) return own;
        foreach (var dir in (Environment.GetEnvironmentVariable("PATH") ?? "").Split(Path.PathSeparator, StringSplitOptions.RemoveEmptyEntries))
        {
            try
            {
                var candidate = Path.Combine(dir.Trim(), "node.exe");
                if (File.Exists(candidate)) return candidate;
            }
            catch { /* a broken PATH entry */ }
        }
        // Right after the installer put Node.js on the PC, this program may
        // still have the PATH from before. Node.js's own installer records
        // where it is.
        try
        {
            using var key = Microsoft.Win32.RegistryKey.OpenBaseKey(Microsoft.Win32.RegistryHive.LocalMachine, Microsoft.Win32.RegistryView.Registry64).OpenSubKey(@"SOFTWARE\Node.js");
            var dir = key?.GetValue("InstallPath") as string;
            if (!string.IsNullOrWhiteSpace(dir) && File.Exists(Path.Combine(dir, "node.exe"))) return Path.Combine(dir, "node.exe");
        }
        catch { /* no such entry */ }
        var usual = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "nodejs", "node.exe");
        if (File.Exists(usual)) return usual;
        return "";
    }
}
