using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text.Json;
using System.Threading.Tasks;
using Microsoft.UI.Input;
using Microsoft.UI.Windowing;
using Microsoft.UI.Xaml;
using Microsoft.Web.WebView2.Core;
using Windows.Graphics;
using Windows.Storage.Streams;

namespace Nottee;

// The window shows the hub's own web GUI. Closing it only hides it: nottee
// keeps running in the tray until "Quit" is chosen there.
public sealed partial class MainWindow : Window
{
    private readonly App _app;
    private readonly Paths _paths;
    private bool _loading;
    private bool _loaded;
    private bool _closeForReal;

    public bool PageLoaded { get; private set; }

    public MainWindow(App app, Paths paths)
    {
        _app = app;
        _paths = paths;
        InitializeComponent();
        ReadTheme();
        var icon = Path.Combine(AppContext.BaseDirectory, "nottee.ico");
        if (File.Exists(icon)) AppWindow.SetIcon(icon);
        var scale = KeepMinimumSize();
        var area = DisplayArea.GetFromWindowId(AppWindow.Id, DisplayAreaFallback.Nearest).WorkArea;
        AppWindow.Resize(new SizeInt32(Math.Min((int)(1320 * scale), area.Width), Math.Min((int)(900 * scale), area.Height)));
        _ui.TextScaleFactorChanged += (_, _) => DispatcherQueue.TryEnqueue(() => KeepMinimumSize());
        AppWindow.Changed += (_, e) => { if (e.DidPositionChange) KeepMinimumSize(); };
        if (AppWindowTitleBar.IsCustomizationSupported())
        {
            // No title bar: the page is the top of the window (frame.js).
            AppWindow.TitleBar.ExtendsContentIntoTitleBar = true;
            AppWindow.TitleBar.PreferredHeightOption = TitleBarHeightOption.Tall;
            AppWindow.TitleBar.IconShowOptions = IconShowOptions.HideIconAndSystemMenu;
        }
        PaintFrame();
        _ui.ColorValuesChanged += (_, _) => DispatcherQueue.TryEnqueue(() => PaintFrame());
        Activated += (_, e) =>
        {
            _active = e.WindowActivationState != WindowActivationState.Deactivated;
            PaintFrame();
        };
        Closed += (_, e) =>
        {
            if (_closeForReal) return;
            e.Handled = true;
            AppWindow.Hide();
        };
        Apply(HubStatus.Starting);
    }

    // Below this size the page would have to hide its list of meetings. Windows
    // counts in pixels of the screen, so the size follows the screen's scale,
    // also when the window is moved to another screen, and the text size set in
    // Windows (Accessibility), by which the web view enlarges the whole page.
    // A small screen wins.
    private const int MinWidth = 840, MinHeight = 560;
    private readonly Windows.UI.ViewManagement.UISettings _ui = new();
    private double _scale;

    private double KeepMinimumSize()
    {
        var dpi = GetDpiForWindow(WinRT.Interop.WindowNative.GetWindowHandle(this));
        var scale = dpi / 96.0 * _ui.TextScaleFactor;
        if (scale == _scale || AppWindow.Presenter is not OverlappedPresenter presenter) return scale;
        _scale = scale;
        var screen = DisplayArea.GetFromWindowId(AppWindow.Id, DisplayAreaFallback.Nearest).WorkArea;
        presenter.PreferredMinimumWidth = Math.Min((int)(MinWidth * scale), screen.Width);
        presenter.PreferredMinimumHeight = Math.Min((int)(MinHeight * scale), screen.Height);
        TellBar();
        return scale;
    }

    // Tells the page how much of its top the window's buttons take.
    private void TellBar()
    {
        if (!_loaded || !AppWindow.TitleBar.ExtendsContentIntoTitleBar) return;
        Web.CoreWebView2.PostWebMessageAsJson(JsonSerializer.Serialize(new { height = AppWindow.TitleBar.Height, right = AppWindow.TitleBar.RightInset }));
    }

    // The page's answer: the places in that strip that take clicks. Everything
    // else there moves the window, as a title bar does.
    private void OnPageMessage(string json)
    {
        try
        {
            using var message = JsonDocument.Parse(json);
            if (message.RootElement.TryGetProperty("ready", out _)) { TellBar(); return; }
            if (message.RootElement.TryGetProperty("drawn", out _)) { PageDrawn("page drawn"); return; }
            if (message.RootElement.TryGetProperty("mini", out _)) { _app.ShowStrip(); return; }
            if (message.RootElement.TryGetProperty("theme", out var theme)) { UseTheme(theme.GetString() ?? ""); return; }
            if (message.RootElement.TryGetProperty("panel", out var panel) && panel.GetBoolean() != _panel) { _panel = !_panel; PaintButtons(); }
            if (!message.RootElement.TryGetProperty("clicks", out var clicks) || clicks.GetArrayLength() > 20) return;
            var places = new List<RectInt32>();
            foreach (var r in clicks.EnumerateArray()) places.Add(new RectInt32(r[0].GetInt32(), r[1].GetInt32(), r[2].GetInt32(), r[3].GetInt32()));
            InputNonClientPointerSource.GetForWindowId(AppWindow.Id).SetRegionRects(NonClientRegionKind.Passthrough, places.ToArray());
        }
        catch (Exception ex) { _app.Log.Write("window: a message of the page was not understood: " + ex.Message); }
    }

    // The title bar and the border in the colours of the page: --paper, --ink,
    // --muted and --line at the top of server/public/app.css, light and dark.
    // Windows 10 knows only the light or dark bar and ignores the colours. With
    // a contrast theme everything is left to Windows.
    private bool _active = true;
    private bool _dark;
    private bool? _forced;   // self-test: true is dark, false is light

    // The owner's theme: "dark", "light", or "" for the one Windows has. The
    // page says it (appearance.js) whenever it is loaded or the choice changes.
    // It is kept in a file of the app, so that the next start paints its frame
    // and its splash screen right before there is a page to ask.
    private string _theme = "";
    private string ThemeFile => Path.Combine(_paths.StateDir, "theme.txt");

    private void ReadTheme()
    {
        try
        {
            var kept = File.ReadAllText(ThemeFile).Trim();
            if (kept is "dark" or "light") _theme = kept;
        }
        catch { /* no choice was made yet */ }
    }

    private void UseTheme(string theme)
    {
        theme = theme is "dark" or "light" ? theme : "";
        if (theme == _theme) return;
        _theme = theme;
        try
        {
            Directory.CreateDirectory(_paths.StateDir);
            File.WriteAllText(ThemeFile, theme);
        }
        catch (Exception ex) { _app.Log.Write("window: the theme could not be kept: " + ex.Message); }
        PaintFrame();
    }

    private void PaintFrame()
    {
        var back = _ui.GetColorValue(Windows.UI.ViewManagement.UIColorType.Background);
        var dark = _forced ?? (_theme == "" ? back.R + back.G + back.B < 384 : _theme == "dark");
        // The app's own notices (a hub that does not start) in the same theme.
        if (Content is FrameworkElement root)
            root.RequestedTheme = _forced == null && _theme != "" ? (dark ? ElementTheme.Dark : ElementTheme.Light) : ElementTheme.Default;
        _dark = dark;
        _app.OnTheme(dark);
        SetLoading();
        var contrast = new Windows.UI.ViewManagement.AccessibilitySettings().HighContrast;
        var paper = dark ? 0x12151c : 0xf3f5f8;
        var text = _active ? (dark ? 0xe8ecf4 : 0x1b2233) : (dark ? 0x98a3b8 : 0x5f6b85);
        var line = dark ? 0x2c3444 : 0xd9dee8;
        Dwm(20, dark ? 1 : 0);                                  // DWMWA_USE_IMMERSIVE_DARK_MODE
        Dwm(34, contrast ? WindowsDecides : Bgr(line));         // DWMWA_BORDER_COLOR
        Dwm(35, contrast ? WindowsDecides : Bgr(paper));        // DWMWA_CAPTION_COLOR
        Dwm(36, contrast ? WindowsDecides : Bgr(text));         // DWMWA_TEXT_COLOR
        PaintButtons();
        // The same colour behind the page, so nothing flashes while it loads.
        var under = Rgb(paper);
        Web.DefaultBackgroundColor = under;
        // The animation has its own background, so the splash screen keeps the
        // page's colours also with a contrast theme.
        Splash.Background = new Microsoft.UI.Xaml.Media.SolidColorBrush(under);
        SplashText.Foreground = new Microsoft.UI.Xaml.Media.SolidColorBrush(Rgb(dark ? 0x98a3b8 : 0x5f6b85));
        if (contrast) Notice.ClearValue(Microsoft.UI.Xaml.Controls.Panel.BackgroundProperty);
        else Notice.Background = new Microsoft.UI.Xaml.Media.SolidColorBrush(under);
    }

    // The window's three buttons, in the colour of what the page shows under
    // them: the page itself (--paper), or the text of a meeting (--surface).
    private bool _panel;

    private void PaintButtons()
    {
        var bar = AppWindow.TitleBar;
        if (!bar.ExtendsContentIntoTitleBar) return;
        var contrast = new Windows.UI.ViewManagement.AccessibilitySettings().HighContrast;
        Windows.UI.Color? Own(int rgb) => contrast ? null : Rgb(rgb);
        var under = _panel ? (_dark ? 0x1a1f2a : 0xffffff) : (_dark ? 0x12151c : 0xf3f5f8);
        bar.ButtonBackgroundColor = bar.ButtonInactiveBackgroundColor = Own(under);
        bar.ButtonForegroundColor = bar.ButtonHoverForegroundColor = bar.ButtonPressedForegroundColor = Own(_dark ? 0xe8ecf4 : 0x1b2233);
        bar.ButtonInactiveForegroundColor = Own(_dark ? 0x98a3b8 : 0x5f6b85);
        bar.ButtonHoverBackgroundColor = bar.ButtonPressedBackgroundColor = Own(_dark ? 0x2c3444 : 0xd9dee8);
    }

    private const int WindowsDecides = -1;   // DWMWA_COLOR_DEFAULT
    private static Windows.UI.Color Rgb(int rgb) => Windows.UI.Color.FromArgb(255, (byte)(rgb >> 16), (byte)(rgb >> 8), (byte)rgb);
    private static int Bgr(int rgb) => ((rgb & 0xff) << 16) | (rgb & 0xff00) | (rgb >> 16);
    private void Dwm(int attribute, int value) => DwmSetWindowAttribute(WinRT.Interop.WindowNative.GetWindowHandle(this), attribute, ref value, sizeof(int));

    // Self-test: a picture of the window with its frame, light or dark.
    public async Task<string> ShowFrameAsync(bool dark, string file)
    {
        _forced = dark;
        Web.CoreWebView2.Profile.PreferredColorScheme = dark ? CoreWebView2PreferredColorScheme.Dark : CoreWebView2PreferredColorScheme.Light;
        PaintFrame();
        // On top of everything, so that no other window gets into the picture.
        if (AppWindow.Presenter is OverlappedPresenter p0) p0.IsAlwaysOnTop = true;
        BringToFront();
        await Task.Delay(900);
        var (at, size) = (AppWindow.Position, AppWindow.Size);
        using var picture = new System.Drawing.Bitmap(size.Width, size.Height);
        using (var g = System.Drawing.Graphics.FromImage(picture)) g.CopyFromScreen(at.X, at.Y, 0, 0, picture.Size);
        picture.Save(file, System.Drawing.Imaging.ImageFormat.Png);
        // What Windows does with a press there: 1 page, 2 moves the window, 8 9 20 its buttons.
        var links = await Web.CoreWebView2.ExecuteScriptAsync("[...document.querySelectorAll('.rail-head a')].filter(a=>a.offsetWidth).map(a=>{const r=a.getBoundingClientRect();return [Math.round((r.left+r.width/2)*devicePixelRatio),Math.round((r.top+r.height/2)*devicePixelRatio)]})");
        var hits = "";
        var corner = new POINT();
        ClientToScreen(WinRT.Interop.WindowNative.GetWindowHandle(this), ref corner);
        long Hit(int x, int y)
        {
            var p = new POINT { X = corner.X + x, Y = corner.Y + y };
            return SendMessage(WindowFromPoint(p), 0x0084, IntPtr.Zero, (IntPtr)((p.Y << 16) | (p.X & 0xffff))).ToInt64();
        }
        using (var places = JsonDocument.Parse(links)) foreach (var p in places.RootElement.EnumerateArray()) hits += Hit(p[0].GetInt32(), p[1].GetInt32()) + " ";
        var wide = AppWindow.ClientSize.Width;
        hits += $"| empty {Hit(wide / 2, 24)} {Hit(6, 24)} | buttons {Hit(wide - 115, 20)} {Hit(wide - 70, 20)} {Hit(wide - 20, 20)} | below {Hit(wide / 2, 200)}";
        return $"bar {AppWindow.TitleBar.Height} right {AppWindow.TitleBar.RightInset} links {hits} active={_active} title bar #{picture.GetPixel(size.Width / 2, 12).Name} page #{picture.GetPixel(size.Width - 60, 60).Name} border #{picture.GetPixel(size.Width / 2, 0).Name}";
    }

    // Self-test: the splash screen, photographed five times.
    public async Task<string> PhotographSplashAsync(bool dark, string file)
    {
        _forced = dark;
        PaintFrame();
        ShowSplash(HubStatus.Starting.Headline);
        if (AppWindow.Presenter is OverlappedPresenter p) p.IsAlwaysOnTop = true;
        BringToFront();
        await Task.Delay(700);
        var (at, size) = (AppWindow.Position, AppWindow.Size);
        for (var i = 0; i < 5; i++)
        {
            using var picture = new System.Drawing.Bitmap(size.Width, size.Height);
            using (var g = System.Drawing.Graphics.FromImage(picture)) g.CopyFromScreen(at.X, at.Y, 0, 0, picture.Size);
            picture.Save(file + i + ".png", System.Drawing.Imaging.ImageFormat.Png);
            await Task.Delay(400);
        }
        HideSplash();
        await Task.Delay(600);
        return "animations=" + _ui.AnimationsEnabled + " splash gone=" + (Splash.Visibility == Visibility.Collapsed);
    }

    // Self-test: tries to make the window tiny on every screen.
    public async Task<string> TryTinyAsync()
    {
        var found = "";
        var screens = DisplayArea.FindAll();
        for (var i = 0; i < screens.Count; i++)
        {
            var at = screens[i].WorkArea;
            AppWindow.Move(new PointInt32(at.X + 20, at.Y + 20));
            await Task.Delay(700);
            AppWindow.Resize(new SizeInt32(300, 200));
            await Task.Delay(700);
            found += $"screen {i}: {at.Width}x{at.Height} scale {_scale} window {AppWindow.Size.Width}x{AppWindow.Size.Height} page {await Web.CoreWebView2.ExecuteScriptAsync("innerWidth+'x'+innerHeight+' list '+(document.getElementById('list').offsetWidth>0)+' main '+(document.getElementById('main').offsetWidth>0)")}; ";
        }
        return found;
    }

    public bool Dark => _dark;

    // The owner has the window in front of them, not in the tray or the task bar.
    public bool OnScreen => AppWindow.IsVisible && AppWindow.Presenter is not OverlappedPresenter { State: OverlappedPresenterState.Minimized };

    // Leads the page to a meeting, unless something is being typed there.
    public void OpenMeeting(string id)
    {
        if (!PageLoaded || !System.Text.RegularExpressions.Regex.IsMatch(id, "^[A-Za-z0-9_-]{1,120}$")) return;
        _ = Web.CoreWebView2.ExecuteScriptAsync("if (!location.hash.startsWith('#/settings') && !document.querySelector('#main textarea')) location.hash = '#/m/" + id + "'");
    }

    public void CloseForReal()
    {
        _closeForReal = true;
        Close();
    }

    public void BringToFront()
    {
        AppWindow.Show();
        Activate();
        SetForegroundWindow(WinRT.Interop.WindowNative.GetWindowHandle(this));
    }

    public void Apply(HubStatus status)
    {
        if (status.Up)
        {
            Notice.Visibility = Visibility.Collapsed;
            if (!_loaded) _ = LoadAsync();
            if (_drawn) HideSplash();
            return;
        }
        if (status.Kind == HubKind.Starting)
        {
            Notice.Visibility = Visibility.Collapsed;
            ShowSplash(status.Headline);
            return;
        }
        HideSplash();
        NoticeTitle.Text = status.Headline;
        NoticeText.Text = status.Detail;
        NoticeRetry.Visibility = status.Kind == HubKind.Down && status.Detail != "" ? Visibility.Visible : Visibility.Collapsed;
        NoticeLogs.Visibility = status.Kind == HubKind.Down ? Visibility.Visible : Visibility.Collapsed;
        Notice.Visibility = Visibility.Visible;
    }

    /* ---------- the splash screen ---------- */

    public string Shown => Notice.Visibility == Visibility.Visible ? "message: " + NoticeTitle.Text : _splash ? "splash" : "page";

    private readonly Stopwatch _sinceStart = Stopwatch.StartNew();
    private bool _drawn;        // the page has drawn itself
    private bool _splash;
    private string _picture = "";

    private void ShowSplash(string text)
    {
        SplashText.Text = text;
        if (_splash) return;
        _splash = true;
        Splash.Opacity = 1;
        Splash.Visibility = Visibility.Visible;
        SetLoading();
    }

    // The animation in the colours of the page. When animations are switched
    // off in Windows it stands still: its first picture is the written lines.
    private void SetLoading()
    {
        var picture = _splash ? "loading-" + (_dark ? "dark" : "light") + ".gif" : "";
        if (picture == _picture) return;
        _picture = picture;
        Loading.Source = picture == "" ? null : new Microsoft.UI.Xaml.Media.Imaging.BitmapImage
        {
            AutoPlay = _ui.AnimationsEnabled,
            UriSource = new Uri(Path.Combine(AppContext.BaseDirectory, "assets", picture)),
        };
    }

    private void HideSplash()
    {
        if (!_splash) return;
        _splash = false;
        void Gone()
        {
            if (_splash) return;   // shown again meanwhile
            Splash.Visibility = Visibility.Collapsed;
            SetLoading();
        }
        if (!_ui.AnimationsEnabled || Notice.Visibility == Visibility.Visible) { Gone(); return; }
        var fade = new Microsoft.UI.Xaml.Media.Animation.DoubleAnimation { To = 0, Duration = TimeSpan.FromMilliseconds(220) };
        Microsoft.UI.Xaml.Media.Animation.Storyboard.SetTarget(fade, Splash);
        Microsoft.UI.Xaml.Media.Animation.Storyboard.SetTargetProperty(fade, "Opacity");
        var board = new Microsoft.UI.Xaml.Media.Animation.Storyboard();
        board.Children.Add(fade);
        board.Completed += (_, _) => { board.Stop(); Gone(); };
        board.Begin();
    }

    private void PageDrawn(string how)
    {
        if (_drawn) return;
        _drawn = true;
        _app.Log.Write($"window: {how} after {_sinceStart.ElapsedMilliseconds} ms");
        if (_app.Hub.Status.Up) HideSplash();
    }

    private async Task LoadAsync()
    {
        if (_loading) return;
        _loading = true;
        try
        {
            await Web.EnsureCoreWebView2Async();
            var core = Web.CoreWebView2;
            if (!_loaded)
            {
                core.Settings.IsStatusBarEnabled = false;
                // The page has a menu of its own for every place (menu.js);
                // the browser's menu never shows.
                core.Settings.AreDefaultContextMenusEnabled = false;
                // "Paste" in those menus reads the clipboard. Only nottee's own
                // page may, and only the clipboard: nothing else is allowed here.
                core.PermissionRequested += (_, e) =>
                {
                    if (e.PermissionKind == CoreWebView2PermissionKind.ClipboardRead && IsHub(e.Uri)) e.State = CoreWebView2PermissionState.Allow;
                };
                // The browser's developer tools (F12, "Inspect") are off. A
                // developer sets NOTTEE_APP_DEVTOOLS=1 to have them.
                core.Settings.AreDevToolsEnabled = Environment.GetEnvironmentVariable("NOTTEE_APP_DEVTOOLS") == "1";
                // Only the hub's own pages are shown here. Everything else (the
                // Google sign-in for Drive, a meeting link) opens in the default
                // browser: Google refuses to sign in inside an embedded view.
                core.NavigationStarting += (_, e) =>
                {
                    if (IsHub(e.Uri) || e.Uri.StartsWith("about:", StringComparison.OrdinalIgnoreCase)) return;
                    e.Cancel = true;
                    OpenOutside(e.Uri);
                };
                core.WebMessageReceived += (_, e) => { if (IsHub(e.Source)) OnPageMessage(e.WebMessageAsJson); };
                core.NewWindowRequested += (_, e) =>
                {
                    e.Handled = true;
                    OpenOutside(e.Uri);
                };
                core.NavigationCompleted += async (_, e) =>
                {
                    PageLoaded = e.IsSuccess;
                    _app.Log.Write("window: page loaded, success=" + e.IsSuccess);
                    if (e.IsSuccess)
                    {
                        // The page says when it has drawn itself. If it never does,
                        // the splash screen must not stay in front of it.
                        await Task.Delay(8000);
                        PageDrawn("the page did not report; shown");
                        return;
                    }
                    if (!_app.Hub.Status.Up) return;
                    await Task.Delay(2000);
                    if (_app.Hub.Status.Up) { GiveKey(core); core.Navigate(_paths.BaseUrl + "/"); }
                };
                _loaded = true;
                GiveKey(core);
                core.Navigate(_paths.BaseUrl + "/");
            }
        }
        catch (Exception ex)
        {
            _app.Log.Write("window: the web view could not be started: " + ex.Message);
            NoticeTitle.Text = "The window could not show nottee";
            NoticeText.Text = "The Microsoft Edge WebView2 runtime is needed. nottee itself keeps running, and its page was opened in your browser instead. " + ex.Message;
            Notice.Visibility = Visibility.Visible;
            HideSplash();
            // The hub lets a browser in only through an address it gave out.
            var way = await _app.Hub.EnterUrlAsync();
            if (way != "") OpenOutside(way);
        }
        finally { _loading = false; }
    }

    // The hub shows the owner's meetings only to a page that holds its key.
    // This window gets it as a cookie that scripts cannot read.
    private void GiveKey(CoreWebView2 core)
    {
        var key = _paths.ReadKey();
        if (key == "") return;
        try
        {
            var cookie = core.CookieManager.CreateCookie("nottee_key_" + _paths.Port, key, "127.0.0.1", "/");
            cookie.IsHttpOnly = true;
            cookie.SameSite = CoreWebView2CookieSameSiteKind.Strict;
            cookie.Expires = DateTimeOffset.UtcNow.AddYears(1).ToUnixTimeSeconds();   // seconds since 1970
            core.CookieManager.AddOrUpdateCookie(cookie);
        }
        catch (Exception ex) { _app.Log.Write("window: the key could not be given to the page: " + ex.Message); }
    }

    private bool IsHub(string uri) =>
        uri.StartsWith(_paths.BaseUrl + "/", StringComparison.OrdinalIgnoreCase) || string.Equals(uri, _paths.BaseUrl, StringComparison.OrdinalIgnoreCase);

    private void OpenOutside(string uri)
    {
        if (!Uri.TryCreate(uri, UriKind.Absolute, out var parsed) || (parsed.Scheme != Uri.UriSchemeHttp && parsed.Scheme != Uri.UriSchemeHttps)) return;
        try { Process.Start(new ProcessStartInfo(parsed.AbsoluteUri) { UseShellExecute = true }); }
        catch (Exception ex) { _app.Log.Write("window: could not open a link in the browser: " + ex.Message); }
    }

    private void OnRetry(object sender, RoutedEventArgs e) => _app.Hub.StartAgain();

    private void OnLogs(object sender, RoutedEventArgs e) => _app.OpenLogFolder();

    // For the self-test: a picture of what the web view shows.
    public Task<string> CaptureAsync(string file) => CaptureAsync(Web.CoreWebView2, file);

    public static async Task<string> CaptureAsync(CoreWebView2? core, string file)
    {
        if (core == null) return "no web view yet";
        using var stream = new InMemoryRandomAccessStream();
        await core.CapturePreviewAsync(CoreWebView2CapturePreviewImageFormat.Png, stream);
        var bytes = new byte[stream.Size];
        using (var reader = new DataReader(stream.GetInputStreamAt(0)))
        {
            await reader.LoadAsync((uint)stream.Size);
            reader.ReadBytes(bytes);
        }
        await File.WriteAllBytesAsync(file, bytes);
        return "captured " + bytes.Length + " bytes";
    }

    // For the self-test: the same message the window's X button sends.
    public void PressCloseButton() => PostMessage(WinRT.Interop.WindowNative.GetWindowHandle(this), 0x0010, IntPtr.Zero, IntPtr.Zero);

    [StructLayout(LayoutKind.Sequential)]
    private struct POINT { public int X; public int Y; }

    [DllImport("user32.dll")]
    private static extern bool ClientToScreen(IntPtr hWnd, ref POINT p);

    [DllImport("user32.dll")]
    private static extern IntPtr WindowFromPoint(POINT p);

    [DllImport("user32.dll")]
    private static extern IntPtr SendMessage(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam);

    [DllImport("dwmapi.dll")]
    private static extern int DwmSetWindowAttribute(IntPtr hWnd, int attribute, ref int value, int size);

    [DllImport("user32.dll")]
    private static extern uint GetDpiForWindow(IntPtr hWnd);

    [DllImport("user32.dll")]
    private static extern bool SetForegroundWindow(IntPtr hWnd);

    [DllImport("user32.dll")]
    private static extern bool PostMessage(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam);
}
