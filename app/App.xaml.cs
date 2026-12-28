using System;
using System.Collections.Generic;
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
    // What the owner was told about the recording in progress: which one
    // ("" = none), its title, the warnings already shown, and whether they
    // were told that nottee stopped answering during it.
    private string _toldRecording = "";
    private string _toldTitle = "";
    private readonly HashSet<string> _toldWarnings = new();
    private bool _toldLost;

    public static new App? Current => Application.Current as App;
    public Log Log { get; }
    public Hub Hub { get; }

    public App(Paths paths, string[] args)
    {
        _paths = paths;
        _background = args.Contains("--background");
        var at = Array.IndexOf(args, "--selftest");
        // The self-test drives the app from a file. It is for tests only, so
        // it also needs NOTTEE_APP_SELFTEST=1: an argument alone never switches it on.
        if (at >= 0 && at + 1 < args.Length && Environment.GetEnvironmentVariable("NOTTEE_APP_SELFTEST") == "1") _selfTestDir = args[at + 1];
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
        _markKey = new MarkKey(WinRT.Interop.WindowNative.GetWindowHandle(_window), () => _ = MarkMomentAsync());
        var tray = StartTray();
        Hub.Changed += status => _ui.TryEnqueue(() => OnStatus(status));
        Hub.UpdateWaits += () => _ui.TryEnqueue(Quit);
        Hub.UpdateReady += version => _ui.TryEnqueue(() => Notify("nottee " + version + " is ready", "Open nottee and press Update now.", false));
        Hub.Start();
        // Without a tray icon (at a login Windows may not be ready for one)
        // nottee would run with nothing to see: the window is shown instead,
        // also at a start in the background, and the icon is tried again.
        if (!tray)
        {
            Log.Write("no tray icon: showing the window instead and trying the icon again");
            RetryTray();
        }
        if (!_background || !tray) _window.BringToFront();
        if (_selfTestDir != "") StartSelfTest();
    }

    public void ShowWindowFromAnywhere() => _ui.TryEnqueue(() => ShowWhole());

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

    // True when the icon is in the tray.
    private bool StartTray()
    {
        try
        {
            // For the self-test only: a start where the icon cannot be made.
            if (_selfTestDir != "" && Environment.GetEnvironmentVariable("NOTTEE_APP_NO_TRAY") == "1")
                throw new InvalidOperationException("switched off by NOTTEE_APP_NO_TRAY for the self-test");
            _tray = new TaskbarIcon
            {
                ContextMenuMode = ContextMenuMode.PopupMenu,
                NoLeftClickDelay = true,
                LeftClickCommand = new Do(() => ShowWhole()),
                DoubleClickCommand = new Do(() => ShowWhole()),
            };
            ShowStatus(_shown);
            _tray.ForceCreate();
            Log.Write("tray icon created=" + _tray.IsCreated);
            if (_tray.IsCreated) return true;
        }
        catch (Exception ex) { Log.Write("tray icon failed: " + ex); }
        try { _tray?.Dispose(); } catch { }
        _tray = null;
        return false;
    }

    private DispatcherQueueTimer? _trayTimer;   // held here, or it is cleaned up and stops

    // Every 10 seconds for 5 minutes, until the icon is there.
    private void RetryTray()
    {
        var timer = _trayTimer = _ui.CreateTimer();
        timer.Interval = TimeSpan.FromSeconds(10);
        var tries = 0;
        timer.Tick += (_, _) =>
        {
            if (_quitting || _tray != null) { timer.Stop(); return; }
            tries++;
            if (StartTray()) Log.Write("tray icon created at try " + tries);
            else if (tries < 30) return;
            else Log.Write("tray icon: gave up after 5 minutes. The window stays the only way to see nottee.");
            timer.Stop();
        };
        timer.Start();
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
        menu.Items.Add(new MenuFlyoutItem { Text = "Open nottee", Command = new Do(() => ShowWhole()) });
        menu.Items.Add(new MenuFlyoutSeparator());
        menu.Items.Add(new MenuFlyoutItem { Text = status.Headline, IsEnabled = false });
        if (status.Recording)
            menu.Items.Add(new MenuFlyoutItem { Text = "Mark this moment", Command = new Do(() => _ = MarkMomentAsync()) });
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

    /* ---------- the strip shown while a recording runs ---------- */

    private MiniWindow? _strip;
    private MarkKey? _markKey;
    private string _stripFor = "";      // the recording for which it was decided
    private string _keyAsked = "";      // the key the owner was told about

    // One decision for each recording: it becomes a strip when it starts and
    // the window is open. A window in the tray stays there, and once the owner
    // brings the whole window back it stays.
    private void FollowRecording(HubStatus before, HubStatus status)
    {
        if (status.MarkKey != _keyAsked && status.Up)
        {
            _keyAsked = status.MarkKey;
            if (_markKey?.Free(status.MarkKey) == false)
                Notify("The key " + status.MarkKey + " is taken", "Another program uses it. Choose another key for “Mark this moment” in Settings, Appearance.", true);
        }
        if (status.Up) _markKey?.Hold(status.Recording ? status.MarkKey : "");
        if (status.Recording)
        {
            if (status.RecordingId == _stripFor) return;
            _stripFor = status.RecordingId;
            // A recording that was found at the start of the app: the owner
            // has just opened the window, so it stays.
            if (status.Shrink && before.Up && _window!.OnScreen) ShowStrip();
        }
        else if (status.Up)
        {
            // A hub that does not answer for a while ends nothing: the strip says so.
            var was = _stripFor;
            _stripFor = "";
            if (_strip == null) return;
            CloseStrip();
            _window!.AppWindow.Show(false);   // without taking the keyboard from another program
            _window.OpenMeeting(was);
        }
    }

    public void ShowStrip()
    {
        if (_strip != null || !_shown.Recording || _quitting) return;
        try
        {
            var strip = _strip = new MiniWindow(this, _paths, _window!.Dark, _window.AppWindow.Id);
            // The window goes only when the strip can be seen.
            strip.Ready += () => { if (_strip == strip) _window?.AppWindow.Hide(); };
            strip.AppWindow.Show(false);
            Log.Write("strip: shown, glass=" + strip.HasGlass);
        }
        catch (Exception ex)
        {
            Log.Write("strip failed: " + ex);
            CloseStrip();
        }
    }

    public void ShowWhole(bool meeting = false)
    {
        CloseStrip();
        _window?.BringToFront();
        if (meeting) _window?.OpenMeeting(_shown.RecordingId);
    }

    private void CloseStrip()
    {
        var strip = _strip;
        _strip = null;
        try { strip?.CloseForReal(); } catch (Exception ex) { Log.Write("strip: " + ex.Message); }
    }

    public void OnTheme(bool dark) => _strip?.UseTheme(dark);

    public async Task MarkMomentAsync()
    {
        var problem = await Hub.MarkMomentAsync();
        if (problem != "") Notify("nottee", problem, true);
        // The strip and the window show it themselves.
        else if (_strip == null && _window?.OnScreen != true) Notify("Marked", "It becomes a highlight in the transcript.", false);
    }

    public async Task StopRecordingAsync()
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
        FollowRecording(before, status);

        if (status.Recording)
        {
            // Warnings not shown yet for this recording, as text.
            var recording = status.RecordingId == "" ? "?" : status.RecordingId;
            var known = recording == _toldRecording;
            if (!known) _toldWarnings.Clear();
            var fresh = new List<string>();
            foreach (var line in status.Warnings.Split('\n', StringSplitOptions.RemoveEmptyEntries))
            {
                var tab = line.IndexOf('\t');
                var code = tab < 0 ? line : line[..tab];
                var text = tab < 0 ? "" : line[(tab + 1)..];
                if (_toldWarnings.Add(code)) fresh.Add(text == "" ? status.Detail : text);
            }
            if (status.Warned && status.Warnings == "" && _toldWarnings.Add("?")) fresh.Add(status.Detail);
            var title = status.Title == "" ? "" : status.Title + ". ";

            if (!known)
            {
                // A recording is announced once, also when nottee did not
                // answer for a while in between.
                _toldRecording = recording;
                _toldLost = false;
                if (fresh.Count > 0) Notify("Recording started, with a warning", title + string.Join(" ", fresh), true);
                else Notify("Recording started", status.Title == "" ? "nottee is recording." : status.Title, false);
            }
            else
            {
                if (_toldLost) Notify("Recording continues", title + "nottee answers again and is still recording.", false);
                _toldLost = false;
                if (fresh.Count > 0) Notify("Recording: " + (fresh.Count == 1 ? "a new warning" : "new warnings"), title + string.Join(" ", fresh), true);
            }
            _toldTitle = status.Title;
        }
        else if (_toldRecording != "")
        {
            var title = _toldTitle == "" ? "" : _toldTitle + ". ";
            if (status.Up)
            {
                if (_toldLost) Notify("Recording ended", title + "nottee answers again and is no longer recording.", true);
                else Notify("Recording stopped", _toldTitle == "" ? "The recording has ended." : _toldTitle, false);
                _toldRecording = "";
                _toldTitle = "";
                _toldWarnings.Clear();
                _toldLost = false;
            }
            else if (status.Kind == HubKind.Down && !_toldLost)
            {
                // The hub stopped or hangs in the middle of a recording.
                _toldLost = true;
                Notify("Recording interrupted", title + "nottee stopped answering during the recording (" + status.Headline + "). The sound may no longer be recorded.", true);
            }
        }

        if (status.Kind == HubKind.Problem && before.Kind != HubKind.Problem)
            Notify(status.Headline, status.Detail, true);
        // One restart of the hub is not worth a notification; giving up is.
        if (status.Kind == HubKind.Down && status.Headline == "nottee is not running" && status.Detail != "" && before != status)
            Notify(status.Headline, status.Detail, true);
    }

    private void Notify(string title, string message, bool warning)
    {
        Log.Write($"notification: {title}: {message}");
        if (_quitting) return;
        // No tray icon, so no notification: the window comes up instead.
        if (_tray == null)
        {
            if (_strip == null) _window?.BringToFront();
            return;
        }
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
        _markKey?.Dispose();
        CloseStrip();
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
    private DispatcherQueueTimer? _selfTestTimer;   // held here, or it is cleaned up and stops

    private void StartSelfTest()
    {
        Directory.CreateDirectory(_selfTestDir);
        var timer = _selfTestTimer = _ui.CreateTimer();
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
                return $"kind={_shown.Kind}; headline={_shown.Headline}; owned={Hub.Owned}; visible={_window!.AppWindow.IsVisible}; page={_window.PageLoaded}; shows={_window.Shown}; tray={_tray?.IsCreated}; tip={_tray?.ToolTipText}; menu={string.Join(" / ", _tray?.ContextFlyout is MenuFlyout m ? m.Items.Select(i => i is MenuFlyoutItem item ? item.Text : "-") : Array.Empty<string>())}";
            case "capture":
                return await _window!.CaptureAsync(Path.Combine(_selfTestDir, "window.png"));
            case "icons":
                foreach (var (name, status) in new[]
                {
                    ("idle", new HubStatus(HubKind.Idle, "", "", false, "", false)),
                    ("recording", new HubStatus(HubKind.Recording, "", "", true, "", false)),
                    ("recording-warning", new HubStatus(HubKind.Recording, "", "", true, "", true)),
                    ("transcribing", new HubStatus(HubKind.Transcribing, "", "", false, "", false)),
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
            case "frame-dark":
            case "frame-light":
                return await _window!.ShowFrameAsync(command == "frame-dark", Path.Combine(_selfTestDir, command + ".png"));
            case "splash-dark":
            case "splash-light":
                return await _window!.PhotographSplashAsync(command == "splash-dark", Path.Combine(_selfTestDir, command + "-"));
            // The strip: what it shows, its buttons, its menu, its place.
            case "strip":
                if (_strip == null) return $"none; window visible={_window!.AppWindow.IsVisible}";
                return $"visible={_strip.AppWindow.IsVisible} drawn={_strip.Drawn} glass={_strip.HasGlass} at={_strip.AppWindow.Position.X},{_strip.AppWindow.Position.Y} size={_strip.AppWindow.Size.Width}x{_strip.AppWindow.Size.Height}; window visible={_window!.AppWindow.IsVisible}; menu={string.Join(" / ", _strip.Menu().Items.Select(i => i is MenuFlyoutItem item ? item.Text : "-"))}; page={await _strip.AskPageAsync("[document.getElementById('title').textContent,document.getElementById('time').textContent,document.getElementById('said').textContent,document.getElementById('warnings').textContent,document.documentElement.className,innerWidth+'x'+innerHeight].join(' | ')")}";
            case "strip-picture":
                return await _strip!.CaptureAsync(Path.Combine(_selfTestDir, "strip.png"));
            case "strip-mark":
            case "strip-whole":
            case "strip-stop":
                return await _strip!.AskPageAsync($"document.getElementById('{command[6..]}').click()");
            case "strip-move":
                _strip!.MoveTo(new Windows.Graphics.PointInt32(-5000, 40));
                return $"at={_strip.AppWindow.Position.X},{_strip.AppWindow.Position.Y}";
            case "strip-show":
                ShowStrip();
                return "asked";
            case "strip-close":
                PostMessage(WinRT.Interop.WindowNative.GetWindowHandle(_strip!), 0x0010, IntPtr.Zero, IntPtr.Zero);
                return "asked";
            case "key":
                return $"key={_shown.MarkKey} free={_markKey!.Free("Ctrl+Alt+Shift+F11")} sent={PostMessage(WinRT.Interop.WindowNative.GetWindowHandle(_window!), 0x0312, 1, IntPtr.Zero)}";
            case "tiny":
                return await _window!.TryTinyAsync();
            case "autostart-toggle":
                ToggleAutostart();
                return "enabled=" + Autostart.Enabled;
            case "stop-recording":
                await StopRecordingAsync();
                return "asked";
            case "start-again":
                Hub.StartAgain();
                return "asked";
            case "quit":
                Quit();
                return "quitting";
            default:
                return "unknown command";
        }
    }

    [System.Runtime.InteropServices.DllImport("user32.dll")]
    private static extern bool PostMessage(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam);

    private sealed class Do : ICommand
    {
        private readonly Action _action;
        public Do(Action action) { _action = action; }
        public event EventHandler? CanExecuteChanged { add { } remove { } }
        public bool CanExecute(object? parameter) => true;
        public void Execute(object? parameter) => _action();
    }
}
