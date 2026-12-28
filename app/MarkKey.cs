using System;
using System.Runtime.InteropServices;

namespace Nottee;

// The key that marks a moment, in whatever program the owner is. Windows
// gives it to nottee only while a recording runs, so that at any other time
// it does what it always does.
public sealed class MarkKey : IDisposable
{
    private const int Id = 1, WmHotkey = 0x0312;
    private readonly IntPtr _window;
    private readonly Action _pressed;
    private readonly SubclassProc _proc;   // held here, or Windows calls into nothing
    private string _held = "";

    public MarkKey(IntPtr window, Action pressed)
    {
        _window = window;
        _pressed = pressed;
        _proc = OnMessage;
        SetWindowSubclass(window, _proc, 1, 0);
    }

    // "" gives the key back. False: another program has it.
    public bool Hold(string key)
    {
        if (key == _held) return true;
        if (_held != "") UnregisterHotKey(_window, Id);
        _held = "";
        if (key == "") return true;
        if (!Read(key, out var with, out var code) || !RegisterHotKey(_window, Id, with | 0x4000, code)) return false;   // MOD_NOREPEAT
        _held = key;
        return true;
    }

    // Whether Windows would give it, without keeping it.
    public bool Free(string key)
    {
        if (key == "" || key == _held) return true;
        if (!Read(key, out var with, out var code) || !RegisterHotKey(_window, Id + 1, with, code)) return false;
        UnregisterHotKey(_window, Id + 1);
        return true;
    }

    // As the hub writes it (MARK_KEY in server/config.js): "Ctrl+Alt+M", "F9".
    private static bool Read(string key, out uint with, out uint code)
    {
        with = code = 0;
        foreach (var part in key.Split('+'))
        {
            if (part == "Alt") with |= 1;
            else if (part == "Ctrl") with |= 2;
            else if (part == "Shift") with |= 4;
            else if (part.Length == 1 && char.IsAsciiLetterOrDigit(part[0])) code = char.ToUpperInvariant(part[0]);
            else if (part.StartsWith('F') && uint.TryParse(part[1..], out var n) && n is >= 1 and <= 11) code = 0x6F + n;
            else return false;
        }
        return code != 0;
    }

    private IntPtr OnMessage(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam, nuint id, nuint data)
    {
        if (msg == WmHotkey && wParam == Id) { _pressed(); return IntPtr.Zero; }
        return DefSubclassProc(hWnd, msg, wParam, lParam);
    }

    public void Dispose()
    {
        Hold("");
        RemoveWindowSubclass(_window, _proc, 1);
    }

    private delegate IntPtr SubclassProc(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam, nuint id, nuint data);

    [DllImport("comctl32.dll")]
    private static extern bool SetWindowSubclass(IntPtr hWnd, SubclassProc proc, nuint id, nuint data);

    [DllImport("comctl32.dll")]
    private static extern bool RemoveWindowSubclass(IntPtr hWnd, SubclassProc proc, nuint id);

    [DllImport("comctl32.dll")]
    private static extern IntPtr DefSubclassProc(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool RegisterHotKey(IntPtr hWnd, int id, uint modifiers, uint key);

    [DllImport("user32.dll")]
    private static extern bool UnregisterHotKey(IntPtr hWnd, int id);
}
