using System;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Threading.Tasks;
using System.Windows.Input;
using H.NotifyIcon;
using H.NotifyIcon.Core;
using Microsoft.UI.Dispatching;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;

namespace Nottee;

public partial class App : Application
{
    private readonly Paths _paths;
    private readonly bool _background;
    private readonly string _selfTestDir = "";
    private DispatcherQueue _ui = null!;
    private MainWindow? _window;
    private TaskbarIcon? _tray;
    private HubStatus _shown = HubStatus.Starting;
    private bool _quitting;

    public static new App? Current => Application.Current as App;
    public Log Log { get; }
    public Hub Hub { get; }

    public App(Paths paths, string[] args)
    {
        _paths = paths;
        _background = args.Contains("--background");
        var at = Array.IndexOf(args, "--selftest");
        if (at >= 0 && at + 1 < args.Length) _selfTestDir = args[at + 1];
        Log = new Log(paths.LogDir, "app.log");
        Hub = new Hub(paths, Log);
        InitializeComponent();
        UnhandledException += (_, e) => Log.Write("unhandled: " + e.Exception);
    }

    protected override void OnLaunched(LaunchActivatedEventArgs args)
    {
        _ui = DispatcherQueue.GetForCurrentThread();
        Log.Write($"app started: folder {_paths.Root}, port {_paths.Port}, background={_background}");
        // The window's browser cache lives with the app's logs, not next to the program.
        Environment.SetEnvironmentVariable("WEBVIEW2_USER_DATA_FOLDER", Path.Combine(_paths.StateDir, "WebView2"));

        _window = new MainWindow(this, _paths);
        StartTray();
        Hub.Changed += status => _ui.TryEnqueue(() => OnStatus(status));
        Hub.Start();
        if (!_background) _window.BringToFront();
        if (_selfTestDir != "") StartSelfTest();
    }

    public void ShowWindowFromAnywhere() => _ui.TryEnqueue(() => _window?.BringToFront());

    public void OpenLogFolder()
    {
        try
        {
            Directory.CreateDirectory(_paths.LogDir);
            Process.Start(new ProcessStartInfo("explorer.exe") { ArgumentList = { _paths.LogDir }, UseShellExecute = false });
        }
        catch (Exception ex) { Log.Write("could not open the log folder: " + ex.Message); }
    }

    /* ---------- tray icon ---------- */

    private void StartTray()
    {
        try
        {
            _tray = new TaskbarIcon
            {
                ContextMenuMode = ContextMenuMode.PopupMenu,
                NoLeftClickDelay = true,
                LeftClickCommand = new Do(() => _window?.BringToFront()),
                DoubleClickCommand = new Do(() => _window?.BringToFront()),
            };
            ShowStatus(HubStatus.Starting);
            _tray.ForceCreate();
            Log.Write("tray icon created=" + _tray.IsCreated);
        }
        catch (Exception ex) { Log.Write("tray icon failed: " + ex); }
    }

    private void ShowStatus(HubStatus status)
    {
        if (_tray == null) return;
        _tray.Icon = TrayIcons.For(status);
        // Windows cuts a tray tooltip at 127 characters.
        var tip = "nottee: " + status.Headline;
        _tray.ToolTipText = tip.Length > 120 ? tip[..120] : tip;
        _tray.ContextFlyout = Menu(status);
    }

    private MenuFlyout Menu(HubStatus status)
    {
        var menu = new MenuFlyout();
        menu.Items.Add(new MenuFlyoutItem { Text = "Open nottee", Command = new Do(() => _window?.BringToFront()) });
        menu.Items.Add(new MenuFlyoutSeparator());
        menu.Items.Add(new MenuFlyoutItem { Text = status.Headline, IsEnabled = false });
        if (status.Recording)
            menu.Items.Add(new MenuFlyoutItem { Text = "Stop the recording", Command = new Do(() => _ = StopRecordingAsync()) });
        if (status.Kind == HubKind.Down && status.Detail != "")
            menu.Items.Add(new MenuFlyoutItem { Text = "Start again", Command = new Do(() => Hub.StartAgain()) });
        menu.Items.Add(new MenuFlyoutSeparator());
        var auto = false;
        try { auto = Autostart.Enabled; } catch { }
        menu.Items.Add(new MenuFlyoutItem { Text = (auto ? "✓ " : "") + "Start at login", Command = new Do(ToggleAutostart) });
        menu.Items.Add(new MenuFlyoutItem { Text = "Open the log folder", Command = new Do(OpenLogFolder) });
        menu.Items.Add(new MenuFlyoutSeparator());
        menu.Items.Add(new MenuFlyoutItem { Text = status.Recording ? "Quit (ends the recording)" : "Quit", Command = new Do(Quit) });
        return menu;
    }

    private void ToggleAutostart()
    {
        try
        {
            Autostart.Set(!Autostart.Enabled);
            Log.Write("start at login is now " + (Autostart.Enabled ? "on" : "off"));
        }
        catch (Exception ex) { Log.Write("start at login could not be changed: " + ex.Message); }
        ShowStatus(_shown);
    }

    private async Task StopRecordingAsync()
    {
        var problem = await Hub.StopRecordingAsync();
        if (problem != "") Notify("nottee", problem, true);
    }

    // Never record silently: with no window open, the icon, its tooltip and a
    // notification say when a recording starts, stops or misses a source.
    private void OnStatus(HubStatus status)
    {
        var before = _shown;
        _shown = status;
        Log.Write($"status: {status.Kind}: {status.Headline}{(status.Detail == "" ? "" : " (" + status.Detail + ")")}");
        ShowStatus(status);
        _window?.Apply(status);

        if (status.Recording && !before.Recording)
            Notify("Recording started", status.Title == "" ? "nottee is recording." : status.Title, false);
        else if (status.Recording && status.Warned && !before.Warned)
            Notify("Recording: a sound source is missing", status.Detail, true);
        else if (!status.Recording && before.Recording && status.Up)
            Notify("Recording stopped", before.Title == "" ? "The recording has ended." : before.Title, false);

        if (status.Kind == HubKind.Problem && before.Kind != HubKind.Problem)
            Notify(status.Headline, status.Detail, true);
        // One restart of the hub is not worth a notification; giving up is.
        if (status.Kind == HubKind.Down && status.Headline == "nottee is not running" && status.Detail != "" && before != status)
            Notify(status.Headline, status.Detail, true);
    }

    private void Notify(string title, string message, bool warning)
    {
        Log.Write($"notification: {title}: {message}");
        try
        {
            _tray?.ShowNotification(title: title, message: message.Length > 250 ? message[..250] : message,
                icon: warning ? NotificationIcon.Warning : NotificationIcon.Info);
        }
        catch (Exception ex) { Log.Write("notification failed: " + ex.Message); }
    }

    public void Quit()
    {
        if (_quitting) return;
        _quitting = true;
        Log.Write("quit");
        try { _tray?.Dispose(); } catch { }
        _tray = null;
        _window?.AppWindow.Hide();
        Task.Run(() => Hub.Quit()).ContinueWith(_ => _ui.TryEnqueue(() =>
        {
            _window?.CloseForReal();
            Exit();
        }));
    }

    /* ---------- self-test ---------- */

    // Started with "--selftest <folder>", the app takes one command at a time
    // from <folder>\command.txt and appends the outcome to <folder>\results.log,
    // so a test can drive what a person would do with the mouse.
    private void StartSelfTest()
    {
        Directory.CreateDirectory(_selfTestDir);
        var timer = _ui.CreateTimer();
        timer.Interval = TimeSpan.FromMilliseconds(400);
        var busy = false;
        timer.Tick += async (_, _) =>
        {
            var file = Path.Combine(_selfTestDir, "command.txt");
            if (busy || !File.Exists(file)) return;
            busy = true;
            var command = "";
            try
            {
                command = File.ReadAllText(file).Trim();
                File.Delete(file);
                var outcome = await RunSelfTestAsync(command);
                File.AppendAllText(Path.Combine(_selfTestDir, "results.log"), $"{command} => {outcome}{Environment.NewLine}");
            }
            catch (Exception ex)
            {
                File.AppendAllText(Path.Combine(_selfTestDir, "results.log"), $"{command} => failed: {ex.Message}{Environment.NewLine}");
            }
            busy = false;
        };
        timer.Start();
    }

    private async Task<string> RunSelfTestAsync(string command)
    {
        switch (command)
        {
            case "state":
                return $"kind={_shown.Kind}; headline={_shown.Headline}; owned={Hub.Owned}; visible={_window!.AppWindow.IsVisible}; page={_window.PageLoaded}; tray={_tray?.IsCreated}; tip={_tray?.ToolTipText}; menu={string.Join(" / ", _tray!.ContextFlyout is MenuFlyout m ? m.Items.Select(i => i is MenuFlyoutItem item ? item.Text : "-") : Array.Empty<string>())}";
            case "capture":
                return await _window!.CaptureAsync(Path.Combine(_selfTestDir, "window.png"));
            case "icons":
                foreach (var (name, status) in new[]
                {
                    ("idle", new HubStatus(HubKind.Idle, "", "", false, "", false)),
                    ("recording", new HubStatus(HubKind.Recording, "", "", true, "", false)),
                    ("recording-warning", new HubStatus(HubKind.Recording, "", "", true, "", true)),
                    ("transcribing", new HubStatus(HubKind.Transcribing, "", "", false, "", false)),
                    ("captions", new HubStatus(HubKind.Captions, "", "", false, "", false)),
                    ("problem", new HubStatus(HubKind.Problem, "", "", false, "", true)),
                    ("down", new HubStatus(HubKind.Down, "", "", false, "", true)),
                })
                {
                    using var icon = (System.Drawing.Icon)TrayIcons.For(status).Clone();
                    using var bitmap = icon.ToBitmap();
                    bitmap.Save(Path.Combine(_selfTestDir, $"tray-{name}.png"), System.Drawing.Imaging.ImageFormat.Png);
                }
                return "icons saved";
            case "hide":
                _window!.AppWindow.Hide();
                return "visible=" + _window.AppWindow.IsVisible;
            case "close-button":
                _window!.PressCloseButton();
                await Task.Delay(500);
                return "visible=" + _window.AppWindow.IsVisible + " (the app keeps running)";
            case "show":
                _window!.BringToFront();
                return "visible=" + _window.AppWindow.IsVisible;
            case "autostart-toggle":
                ToggleAutostart();
                return "enabled=" + Autostart.Enabled;
            case "stop-recording":
                await StopRecordingAsync();
                return "asked";
            case "quit":
                Quit();
                return "quitting";
            default:
                return "unknown command";
        }
    }

    private sealed class Do : ICommand
    {
        private readonly Action _action;
        public Do(Action action) { _action = action; }
        public event EventHandler? CanExecuteChanged { add { } remove { } }
        public bool CanExecute(object? parameter) => true;
        public void Execute(object? parameter) => _action();
    }
}
