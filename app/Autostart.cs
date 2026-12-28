using System;
using System.IO;
using Microsoft.Win32;

namespace Nottee;

// "Start at login": one value under the current user's Run key, written only
// when the owner ticks the menu item and removed when they untick it. The app
// then starts with --background: tray icon only, no window.
public static class Autostart
{
    private const string Key = @"Software\Microsoft\Windows\CurrentVersion\Run";
    private static string Command => $"\"{Environment.ProcessPath}\" --background";

    // The name of the value: "nottee". A copy installed by the test installer
    // (build-installer.cmd test) has a file "nottee.runname" next to
    // nottee.exe holding its own name, so that it can never write or remove
    // the entry of a real install. If that file is there but gives no usable
    // name, this throws and nothing is written: the callers log it.
    // NOTTEE_APP_RUN_NAME, set by tests of the app, comes first.
    private static string Name
    {
        get
        {
            if (Environment.GetEnvironmentVariable("NOTTEE_APP_RUN_NAME") is { Length: > 0 } fromEnv) return fromEnv;
            var file = Path.Combine(AppContext.BaseDirectory, "nottee.runname");
            if (!File.Exists(file)) return "nottee";
            var name = File.ReadAllText(file).Trim('\uFEFF', ' ', '\t', '\r', '\n');
            if (name == "" || name.Length > 60 || name.IndexOfAny(new[] { '\\', '\r', '\n' }) >= 0)
                throw new InvalidOperationException("nottee.runname next to nottee.exe holds no usable name");
            return name;
        }
    }

    public static bool Enabled
    {
        get
        {
            if (Store.Active) return Store.StartsAtLogin;
            using var key = Registry.CurrentUser.OpenSubKey(Key);
            return string.Equals(key?.GetValue(Name) as string, Command, StringComparison.OrdinalIgnoreCase);
        }
    }

    public static void Set(bool on)
    {
        if (Store.Active) { Store.SetStartAtLogin(on); return; }
        using var key = Registry.CurrentUser.OpenSubKey(Key, true) ?? Registry.CurrentUser.CreateSubKey(Key);
        if (on) key.SetValue(Name, Command);
        else key.DeleteValue(Name, false);
    }
}
