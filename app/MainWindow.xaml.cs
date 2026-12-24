using System;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading.Tasks;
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
        var icon = Path.Combine(AppContext.BaseDirectory, "nottee.ico");
        if (File.Exists(icon)) AppWindow.SetIcon(icon);
        AppWindow.Resize(new SizeInt32(1320, 900));
        Closed += (_, e) =>
        {
            if (_closeForReal) return;
            e.Handled = true;
            AppWindow.Hide();
        };
        Apply(HubStatus.Starting);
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
            return;
        }
        NoticeTitle.Text = status.Headline;
        NoticeText.Text = status.Detail;
        NoticeRetry.Visibility = status.Kind == HubKind.Down && status.Detail != "" ? Visibility.Visible : Visibility.Collapsed;
        NoticeLogs.Visibility = status.Kind == HubKind.Down ? Visibility.Visible : Visibility.Collapsed;
        Notice.Visibility = Visibility.Visible;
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
                core.NewWindowRequested += (_, e) =>
                {
                    e.Handled = true;
                    OpenOutside(e.Uri);
                };
                core.NavigationCompleted += async (_, e) =>
                {
                    PageLoaded = e.IsSuccess;
                    _app.Log.Write("window: page loaded, success=" + e.IsSuccess);
                    if (e.IsSuccess || !_app.Hub.Status.Up) return;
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
    public async Task<string> CaptureAsync(string file)
    {
        if (Web.CoreWebView2 == null) return "no web view yet";
        using var stream = new InMemoryRandomAccessStream();
        await Web.CoreWebView2.CapturePreviewAsync(CoreWebView2CapturePreviewImageFormat.Png, stream);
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

    [DllImport("user32.dll")]
    private static extern bool SetForegroundWindow(IntPtr hWnd);

    [DllImport("user32.dll")]
    private static extern bool PostMessage(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam);
}
