using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Text.Json;
using System.Threading.Tasks;
using Microsoft.UI;
using Microsoft.UI.Composition;
using Microsoft.UI.Composition.SystemBackdrops;
using Microsoft.UI.Dispatching;
using Microsoft.UI.Windowing;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Controls.Primitives;
using Microsoft.Web.WebView2.Core;
using Windows.Graphics;
using WinRT;

namespace Nottee;

// The small strip shown instead of the window while a recording runs. What is
// in it is a page of the hub (server/public/mini.html). This class gives it a
// window without a frame, the glass surface where Windows offers one, its
// place on the screen, and its menu, which would not fit into the page.
public sealed class MiniWindow : Window
{
    private readonly App _app;
    private readonly Paths _paths;
    private readonly WebView2 _web = new();
    private readonly Grid _root = new();
    private readonly OverlappedPresenter _presenter;
    private readonly Windows.UI.ViewManagement.UISettings _ui = new();
    private bool _dark;
    private bool _gone;

    // The page has drawn itself: the window behind it can go.
    public event Action? Ready;
    public bool Drawn { get; private set; }

    public MiniWindow(App app, Paths paths, bool dark, WindowId near)
    {
        _app = app;
        _paths = paths;
        _dark = dark;
        Title = "nottee is recording";
        var icon = Path.Combine(AppContext.BaseDirectory, "nottee.ico");
        if (File.Exists(icon)) AppWindow.SetIcon(icon);
        _root.Children.Add(_web);
        Content = _root;
        _presenter = (OverlappedPresenter)AppWindow.Presenter;
        _presenter.SetBorderAndTitleBar(false, false);
        _presenter.IsResizable = _presenter.IsMaximizable = false;
        NoFrame();
        ReadPlaces();
        _presenter.IsAlwaysOnTop = _kept.OnTop;
        var corner = 2;   // DWMWCP_ROUND: Windows 11 rounds the corners, Windows 10 ignores it
        DwmSetWindowAttribute(Handle, 33, ref corner, sizeof(int));
        var scale = GetDpiForWindow(Handle) / 96.0 * _ui.TextScaleFactor;
        PutInPlace(new SizeInt32((int)(560 * scale), (int)(84 * scale)), near);
        // Alt+F4 must not leave a recording without a sign of it.
        Closed += (_, e) =>
        {
            if (_gone) return;
            e.Handled = true;
            _app.ShowWhole();
        };
        _ui.AdvancedEffectsEnabledChanged += OnSurface;
        _ui.ColorValuesChanged += OnSurface;
        Windows.System.Power.PowerManager.EnergySaverStatusChanged += OnSaver;
        Surface();
        _ = LoadAsync();
    }

    // Without a border and a title bar Windows still leaves a frame of 3 pixels.
    private void NoFrame()
    {
        SetWindowLongPtr(Handle, -16, (IntPtr)(GetWindowLongPtr(Handle, -16).ToInt64() & ~0x00C40000L));   // WS_CAPTION, WS_THICKFRAME
        SetWindowLongPtr(Handle, -20, (IntPtr)(GetWindowLongPtr(Handle, -20).ToInt64() & ~0x00020301L));   // the edges of WS_EX
        SetWindowPos(Handle, IntPtr.Zero, 0, 0, 0, 0, 0x0037);   // only: the frame changed
    }

    private IntPtr Handle => WinRT.Interop.WindowNative.GetWindowHandle(this);

    private async Task LoadAsync()
    {
        try
        {
            await _web.EnsureCoreWebView2Async();
            if (_gone) return;
            var core = _web.CoreWebView2;
            core.Settings.IsStatusBarEnabled = false;
            core.Settings.AreDefaultContextMenusEnabled = false;
            core.Settings.IsZoomControlEnabled = false;
            core.Settings.AreDevToolsEnabled = Environment.GetEnvironmentVariable("NOTTEE_APP_DEVTOOLS") == "1";
            // Only this one page of the hub is ever shown here. It is let in by
            // the cookie that the big window's page got.
            var page = _paths.BaseUrl + "/mini.html";
            core.NavigationStarting += (_, e) => { if (e.Uri != page) e.Cancel = true; };
            core.NewWindowRequested += (_, e) => e.Handled = true;
            core.WebMessageReceived += (_, e) => { if (e.Source == page) OnPage(e.WebMessageAsJson); };
            core.NavigationCompleted += (_, _) => TellSurface();
            Surface();
            core.Navigate(page);
        }
        catch (Exception ex) { _app.Log.Write("strip: the page could not be shown: " + ex.Message); }
    }

    private void OnPage(string json)
    {
        if (_gone) return;
        try
        {
            using var message = JsonDocument.Parse(json);
            var m = message.RootElement;
            if (m.TryGetProperty("size", out var size))
                Fit(new SizeInt32(Math.Clamp(size[0].GetInt32(), 200, 4000), Math.Clamp(size[1].GetInt32(), 40, 1200)));
            else if (m.TryGetProperty("drawn", out _)) { Drawn = true; TellSurface(); Ready?.Invoke(); }
            else if (m.TryGetProperty("whole", out _)) _app.ShowWhole();
            else if (m.TryGetProperty("drag", out _)) Drag();
            else if (m.TryGetProperty("menu", out var at)) ShowMenu(at[0].GetDouble(), at[1].GetDouble());
        }
        catch (Exception ex) { _app.Log.Write("strip: a message of the page was not understood: " + ex.Message); }
    }

    /* ---------- the surface ---------- */

    private DesktopAcrylicController? _glass;
    private SystemBackdropConfiguration? _look;

    private void OnSurface(object sender, object e) => DispatcherQueue.TryEnqueue(Surface);
    private void OnSaver(object? sender, object e) => DispatcherQueue.TryEnqueue(Surface);

    public void UseTheme(bool dark)
    {
        _dark = dark;
        Surface();
    }

    // Glass where Windows offers it; the plain colour of the page with a
    // contrast theme, without transparency effects and on battery saver.
    private void Surface()
    {
        if (_gone) return;
        var paper = _dark ? Windows.UI.Color.FromArgb(255, 0x12, 0x15, 0x1c) : Windows.UI.Color.FromArgb(255, 0xf3, 0xf5, 0xf8);
        var glass = false;
        try
        {
            glass = DesktopAcrylicController.IsSupported() && _ui.AdvancedEffectsEnabled
                && !new Windows.UI.ViewManagement.AccessibilitySettings().HighContrast
                && Windows.System.Power.PowerManager.EnergySaverStatus != Windows.System.Power.EnergySaverStatus.On;
            if (glass)
            {
                // The strip is hardly ever the active window. Windows would turn
                // the glass off then, so it is told that the window is active.
                _look ??= new SystemBackdropConfiguration { IsInputActive = true };
                _look.Theme = _dark ? SystemBackdropTheme.Dark : SystemBackdropTheme.Light;
                if (_glass == null)
                {
                    _glass = new DesktopAcrylicController();
                    _glass.AddSystemBackdropTarget(this.As<ICompositionSupportsSystemBackdrop>());
                    _glass.SetSystemBackdropConfiguration(_look);
                }
                _glass.TintColor = _glass.FallbackColor = paper;
                _glass.TintOpacity = 0.3f;
                _glass.LuminosityOpacity = 0.5f;
            }
        }
        catch (Exception ex)
        {
            glass = false;
            _app.Log.Write("strip: no glass: " + ex.Message);
        }
        if (!glass) DropGlass();
        _root.Background = glass ? null : new Microsoft.UI.Xaml.Media.SolidColorBrush(paper);
        _web.DefaultBackgroundColor = glass ? Windows.UI.Color.FromArgb(0, 0, 0, 0) : paper;
        HasGlass = glass;
        TellSurface();
    }

    public bool HasGlass { get; private set; }

    private void DropGlass()
    {
        try { _glass?.RemoveAllSystemBackdropTargets(); _glass?.Dispose(); } catch { }
        _glass = null;
        _look = null;
    }

    private void TellSurface() => _web.CoreWebView2?.PostWebMessageAsJson(JsonSerializer.Serialize(new { glass = HasGlass }));

    /* ---------- its place ---------- */

    // Where the owner put the strip, for each arrangement of screens, and
    // whether it stays in front. Kept in a file of the app.
    private sealed class Kept
    {
        public bool OnTop { get; set; } = true;
        public Dictionary<string, int[]> Places { get; set; } = new();
    }
    private Kept _kept = new();
    private string KeptFile => Path.Combine(_paths.StateDir, "strip.json");

    private void ReadPlaces()
    {
        try { _kept = JsonSerializer.Deserialize<Kept>(File.ReadAllText(KeptFile)) ?? new Kept(); }
        catch { _kept = new Kept(); }   // never moved yet
        _kept.Places ??= new();
    }

    private void Keep()
    {
        try
        {
            Directory.CreateDirectory(_paths.StateDir);
            File.WriteAllText(KeptFile, JsonSerializer.Serialize(_kept));
        }
        catch (Exception ex) { _app.Log.Write("strip: its place could not be kept: " + ex.Message); }
    }

    private static string Screens()
    {
        var all = new List<string>();
        var screens = DisplayArea.FindAll();
        for (var i = 0; i < screens.Count; i++)   // foreach fails on this list
        {
            var at = screens[i].OuterBounds;
            all.Add($"{at.X},{at.Y},{at.Width}x{at.Height}");
        }
        return string.Join(";", all.OrderBy(one => one, StringComparer.Ordinal));
    }

    private void PutInPlace(SizeInt32 size, WindowId near)
    {
        if (_kept.Places.TryGetValue(Screens(), out var kept) && kept is { Length: 2 })
        {
            AppWindow.MoveAndResize(Inside(new RectInt32(kept[0], kept[1], size.Width, size.Height)));
            return;
        }
        // At first: the lower right corner of the screen the window is on.
        var area = DisplayArea.GetFromWindowId(near, DisplayAreaFallback.Nearest).WorkArea;
        AppWindow.MoveAndResize(new RectInt32(area.X + area.Width - size.Width - 24, area.Y + area.Height - size.Height - 24, size.Width, size.Height));
    }

    // Never partly outside of its screen, where a warning could not be read.
    private static RectInt32 Inside(RectInt32 r)
    {
        var area = DisplayArea.GetFromRect(r, DisplayAreaFallback.Nearest).WorkArea;
        r.X = Math.Max(area.X, Math.Min(r.X, area.X + area.Width - r.Width));
        r.Y = Math.Max(area.Y, Math.Min(r.Y, area.Y + area.Height - r.Height));
        return r;
    }

    private void Fit(SizeInt32 size)
    {
        if (size == AppWindow.Size) return;
        // In the lower half of the screen it grows upwards.
        var (at, old) = (AppWindow.Position, AppWindow.Size);
        var area = DisplayArea.GetFromWindowId(AppWindow.Id, DisplayAreaFallback.Nearest).WorkArea;
        var low = at.Y + old.Height / 2 > area.Y + area.Height / 2;
        AppWindow.MoveAndResize(Inside(new RectInt32(at.X, low ? at.Y + old.Height - size.Height : at.Y, size.Width, size.Height)));
    }

    private DispatcherQueueTimer? _drag;   // held here, or it is cleaned up and stops

    // The page says that the mouse was pressed on it; from there the strip
    // follows the mouse until the button is up.
    private void Drag()
    {
        if (!GetCursorPos(out var from)) return;
        var start = AppWindow.Position;
        var button = GetSystemMetrics(23) != 0 ? 0x02 : 0x01;   // SM_SWAPBUTTON
        _drag?.Stop();
        var timer = _drag = DispatcherQueue.CreateTimer();
        timer.Interval = TimeSpan.FromMilliseconds(8);
        timer.Tick += (_, _) =>
        {
            if (_gone || (GetAsyncKeyState(button) & 0x8000) == 0)
            {
                timer.Stop();
                if (!_gone && AppWindow.Position != start) MoveTo(AppWindow.Position);
                return;
            }
            if (GetCursorPos(out var now)) AppWindow.Move(new PointInt32(start.X + now.X - from.X, start.Y + now.Y - from.Y));
        };
        timer.Start();
    }

    // Where the owner leaves it is where it comes up the next time.
    public void MoveTo(PointInt32 to)
    {
        var size = AppWindow.Size;
        var at = Inside(new RectInt32(to.X, to.Y, size.Width, size.Height));
        AppWindow.Move(new PointInt32(at.X, at.Y));
        _kept.Places[Screens()] = new[] { at.X, at.Y };
        Keep();
    }

    /* ---------- its menu ---------- */

    private void ShowMenu(double x, double y) =>
        Menu().ShowAt(_root, new FlyoutShowOptions { Position = new Windows.Foundation.Point(x, y), ShowMode = FlyoutShowMode.Standard });

    public MenuFlyout Menu()
    {
        // It may be larger than the strip.
        var menu = new MenuFlyout { ShouldConstrainToRootBounds = false };
        void Add(string text, Action run)
        {
            var item = new MenuFlyoutItem { Text = text };
            item.Click += (_, _) => run();
            menu.Items.Add(item);
        }
        Add("Mark this moment", () => _ = _app.MarkMomentAsync());
        Add("Open the meeting", () => _app.ShowWhole(true));
        Add("Show the whole window", () => _app.ShowWhole());
        var top = new ToggleMenuFlyoutItem { Text = "Stay on top", IsChecked = _kept.OnTop };
        top.Click += (_, _) => StayOnTop(top.IsChecked);
        menu.Items.Add(top);
        menu.Items.Add(new MenuFlyoutSeparator());
        Add("Stop the recording", () => _ = _app.StopRecordingAsync());
        return menu;
    }

    public void StayOnTop(bool on)
    {
        _presenter.IsAlwaysOnTop = _kept.OnTop = on;
        Keep();
    }

    /* ---------- the end ---------- */

    public void CloseForReal()
    {
        if (_gone) return;
        _gone = true;
        _drag?.Stop();
        _ui.AdvancedEffectsEnabledChanged -= OnSurface;
        _ui.ColorValuesChanged -= OnSurface;
        Windows.System.Power.PowerManager.EnergySaverStatusChanged -= OnSaver;
        AppWindow.Hide();
        // The glass before the window: the other way round the app crashes.
        DropGlass();
        try { _web.Close(); } catch { }
        Close();
    }

    // For the self-test.
    public Task<string> AskPageAsync(string script) => _web.CoreWebView2.ExecuteScriptAsync(script).AsTask();
    public Task<string> CaptureAsync(string file) => MainWindow.CaptureAsync(_web.CoreWebView2, file);

    [StructLayout(LayoutKind.Sequential)]
    private struct POINT { public int X; public int Y; }

    [DllImport("user32.dll")]
    private static extern bool GetCursorPos(out POINT p);

    [DllImport("user32.dll")]
    private static extern short GetAsyncKeyState(int key);

    [DllImport("user32.dll")]
    private static extern int GetSystemMetrics(int index);

    [DllImport("user32.dll")]
    private static extern IntPtr GetWindowLongPtr(IntPtr hWnd, int index);

    [DllImport("user32.dll")]
    private static extern IntPtr SetWindowLongPtr(IntPtr hWnd, int index, IntPtr value);

    [DllImport("user32.dll")]
    private static extern bool SetWindowPos(IntPtr hWnd, IntPtr after, int x, int y, int width, int height, uint flags);

    [DllImport("user32.dll")]
    private static extern uint GetDpiForWindow(IntPtr hWnd);

    [DllImport("dwmapi.dll")]
    private static extern int DwmSetWindowAttribute(IntPtr hWnd, int attribute, ref int value, int size);
}
