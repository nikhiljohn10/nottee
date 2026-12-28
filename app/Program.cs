using System;
using System.Threading;
using System.Threading.Tasks;
using Microsoft.UI.Dispatching;
using Microsoft.UI.Xaml;
using Microsoft.Windows.AppLifecycle;

namespace Nottee;

public static class Program
{
    // One nottee app per hub port. A second start hands over to the first,
    // which then shows its window, and leaves.
    [STAThread]
    public static void Main(string[] args)
    {
        WinRT.ComWrappersSupport.InitializeComWrappers();
        var paths = Paths.Find();
        if (Store.Active && args.Length > 0 && args[0] == "--mcp") { Environment.ExitCode = Store.RunMcp(paths); return; }
        // Started by Windows at login: the tray icon only, no window.
        if (Store.Active && AppInstance.GetCurrent().GetActivatedEventArgs()?.Kind == ExtendedActivationKind.StartupTask) args = [.. args, "--background"];
        var first = AppInstance.FindOrRegisterForKey("nottee-" + paths.Port);
        if (!first.IsCurrent)
        {
            var activation = AppInstance.GetCurrent().GetActivatedEventArgs();
            Task.Run(() => first.RedirectActivationToAsync(activation).AsTask().Wait()).Wait(5000);
            return;
        }
        first.Activated += (_, _) => App.Current?.ShowWindowFromAnywhere();

        // Held while the app runs. The installer and the uninstaller look for
        // it by name and ask to quit nottee first, so program files are never
        // replaced under a running recording.
        using var running = new Mutex(false, "nottee-app-running");
        // The same under a name every login session of the PC sees: with two
        // people signed in, an update by one must not replace program files
        // under the other's recording. Windows may refuse the name to a
        // program with few rights; the local one above then still holds.
        Mutex? everywhere = null;
        try { everywhere = new Mutex(false, @"Global\nottee-app-running"); } catch { /* the local name is enough for one session */ }
        using var keep = everywhere;

        Application.Start(start =>
        {
            SynchronizationContext.SetSynchronizationContext(
                new DispatcherQueueSynchronizationContext(DispatcherQueue.GetForCurrentThread()));
            var app = new App(paths, args);
        });
    }
}
