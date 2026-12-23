using System;
using Microsoft.Win32;

namespace Nottee;

// "Start at login": one value under the current user's Run key, written only
// when the owner ticks the menu item and removed when they untick it. The app
// then starts with --background: tray icon only, no window.
public static class Autostart
{
    private const string Key = @"Software\Microsoft\Windows\CurrentVersion\Run";
    private static string Name => Environment.GetEnvironmentVariable("NOTTEE_APP_RUN_NAME") is { Length: > 0 } name ? name : "nottee";
    private static string Command => $"\"{Environment.ProcessPath}\" --background";

    public static bool Enabled
    {
        get
        {
            using var key = Registry.CurrentUser.OpenSubKey(Key);
            return string.Equals(key?.GetValue(Name) as string, Command, StringComparison.OrdinalIgnoreCase);
        }
    }

    public static void Set(bool on)
    {
        using var key = Registry.CurrentUser.OpenSubKey(Key, true) ?? Registry.CurrentUser.CreateSubKey(Key);
        if (on) key.SetValue(Name, Command);
        else key.DeleteValue(Name, false);
    }
}
