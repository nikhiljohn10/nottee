using System;
using System.Diagnostics;
using System.IO;
using System.Threading.Tasks;
using Windows.ApplicationModel;
using Windows.Storage;

namespace Nottee;

// The edition from the Microsoft Store: the same nottee inside a package
// (scripts\build-store.js puts "nottee.store" into it). Three things differ:
//   - the program folder is read-only and gets a new name with every update,
//     so nothing that is kept may point into it;
//   - what a packaged program writes to the registry is seen by nobody else,
//     so browsers cannot find the connector: they are paired with a code;
//   - Windows installs updates and starts nottee at login.
public static class Store
{
    public static bool Active { get; private set; }

    // Tells every program started from here (the hub, the engine and its
    // setup, the MCP server) where things are kept. They read these variables
    // before anything else, so there is one place that decides.
    public static void Prepare(string root)
    {
        var marker = Path.Combine(root, "nottee.store");
        if (root == "" || !File.Exists(marker)) return;
        string local;
        try { local = ApplicationData.Current.LocalFolder.Path; }
        catch { return; }   // not started as a package
        Active = true;
        // The owner's meetings: in the profile itself. Not in the package's own
        // folder, which Windows deletes with the app, and not in Documents,
        // which OneDrive may copy to the internet.
        var name = File.ReadAllText(marker).Trim();
        Set("NOTTEE_USER_HOME", Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), name));
        var state = Path.Combine(local, "nottee");
        Directory.CreateDirectory(state);
        Set("NOTTEE_STORE", "1");
        Set("NOTTEE_APP_STATE_DIR", state);
        // A short name: some files of the engine have very long paths.
        Set("NOTTEE_ENGINE_HOME", Path.Combine(local, "e"));
    }

    // After the port is known (Paths.Find).
    public static void PrepareKey(string stateDir, int port)
    {
        if (Active) Set("NOTTEE_KEY_FILE", Path.Combine(stateDir, $"hub-{port}.key"));
    }

    private static void Set(string name, string value) => Environment.SetEnvironmentVariable(name, value);

    // "nottee.exe --mcp": the MCP server for Claude. Claude cannot be given a
    // path into the package, whose folder changes its name; it starts the name
    // Windows keeps for the app (the alias in the manifest) and lands here.
    public static int RunMcp(Paths paths)
    {
        var info = new ProcessStartInfo(paths.Node)
        {
            WorkingDirectory = paths.Root,
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardInput = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
        };
        info.ArgumentList.Add(Path.Combine(paths.Root, "mcp", "server.js"));
        using var server = Process.Start(info)!;
        var input = Pump(Console.OpenStandardInput(), server.StandardInput.BaseStream);
        var output = Pump(server.StandardOutput.BaseStream, Console.OpenStandardOutput());
        var errors = Pump(server.StandardError.BaseStream, Console.OpenStandardError());
        // Claude closed its end: the server is told by closing its input.
        input.ContinueWith(_ => { try { server.StandardInput.Close(); } catch { } });
        server.WaitForExit();
        Task.WaitAll(new[] { output, errors }, 2000);
        return server.ExitCode;
    }

    private static Task Pump(Stream from, Stream to) => Task.Run(async () =>
    {
        var buffer = new byte[16384];
        try
        {
            int got;
            while ((got = await from.ReadAsync(buffer)) > 0)
            {
                await to.WriteAsync(buffer.AsMemory(0, got));
                await to.FlushAsync();
            }
        }
        catch { /* the other end is gone */ }
    });

    // Start at login: a task the package declares; Windows lists it in its
    // own settings, where the owner can switch it off for good.
    private const string TaskId = "nottee";

    public static bool StartsAtLogin => Task.Run(async () =>
        (await StartupTask.GetAsync(TaskId)).State is StartupTaskState.Enabled or StartupTaskState.EnabledByPolicy).Result;

    public static void SetStartAtLogin(bool on) => Task.Run(async () =>
    {
        var task = await StartupTask.GetAsync(TaskId);
        if (!on) { task.Disable(); return; }
        var state = await task.RequestEnableAsync();
        if (state is not (StartupTaskState.Enabled or StartupTaskState.EnabledByPolicy))
            throw new InvalidOperationException("Windows has nottee switched off under Settings, Apps, Startup.");
    }).GetAwaiter().GetResult();
}
