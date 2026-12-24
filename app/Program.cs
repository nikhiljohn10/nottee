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

        Application.Start(start =>
        {
            SynchronizationContext.SetSynchronizationContext(
                new DispatcherQueueSynchronizationContext(DispatcherQueue.GetForCurrentThread()));
            var app = new App(paths, args);
        });
    }
}
