using System;
using System.IO;
using System.Text.Json;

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
    public string LogDir => Path.Combine(StateDir, "logs");

    public static Paths Find()
    {
        var paths = new Paths();
        paths.StateDir = Environment.GetEnvironmentVariable("NOTTEE_APP_STATE_DIR") is { Length: > 0 } state
            ? state
            : Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "nottee");

        paths.Root = FindRoot();
        if (paths.Root == "") paths.Problem = "The nottee folder was not found. The app must stay inside the nottee folder (in app\\dist), or NOTTEE_HOME must point to that folder.";

        paths.Port = ReadPort(paths.Root);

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
    // unless the installer left "nottee.home" in it (the hub reads the same
    // file in server\config.js).
    public static string Home(string root)
    {
        try
        {
            var marker = Path.Combine(root, "nottee.home");
            if (File.Exists(marker))
            {
                using var reader = new StreamReader(marker, System.Text.Encoding.UTF8, true);
                var line = (reader.ReadLine() ?? "").Trim();
                if (line != "" && Path.IsPathRooted(line)) return Path.GetFullPath(line);
            }
        }
        catch { /* unreadable: fall back to the nottee folder, as the hub does */ }
        return root;
    }

    // A Node that ships next to nottee (runtime\node.exe) wins over the one on PATH.
    private static string FindNode(string root)
    {
        if (root != "")
        {
            var bundled = Path.Combine(root, "runtime", "node.exe");
            if (File.Exists(bundled)) return bundled;
        }
        foreach (var dir in (Environment.GetEnvironmentVariable("PATH") ?? "").Split(Path.PathSeparator, StringSplitOptions.RemoveEmptyEntries))
        {
            try
            {
                var candidate = Path.Combine(dir.Trim(), "node.exe");
                if (File.Exists(candidate)) return candidate;
            }
            catch { /* a broken PATH entry */ }
        }
        return "";
    }
}
