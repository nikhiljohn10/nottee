using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.IO;

namespace Nottee;

// The tray icon is nottee's icon with a coloured dot for the state:
// red = recording, blue = transcribing, green = capturing captions,
// amber = something needs a look, grey = not running. No dot = idle.
public static class TrayIcons
{
    private static readonly Dictionary<string, Icon> Cache = new();

    public static Icon For(HubStatus status)
    {
        var (dot, mark) = status.Kind switch
        {
            HubKind.Recording => (status.Warned ? Color.FromArgb(240, 160, 20) : Color.FromArgb(225, 45, 45), status.Warned ? "!" : ""),
            HubKind.Transcribing => (Color.FromArgb(50, 120, 235), ""),
            HubKind.Captions => (Color.FromArgb(40, 170, 90), ""),
            HubKind.Problem => (Color.FromArgb(240, 160, 20), "!"),
            HubKind.Down => (Color.FromArgb(130, 130, 130), "!"),
            HubKind.Starting => (Color.FromArgb(130, 130, 130), ""),
            _ => (Color.Empty, ""),
        };
        var key = dot.ToArgb() + mark;
        if (Cache.TryGetValue(key, out var icon)) return icon;
        using var bitmap = Draw(dot, mark);
        icon = Icon.FromHandle(bitmap.GetHicon());
        Cache[key] = icon;
        return icon;
    }

    public static Bitmap Draw(Color dot, string mark)
    {
        var bitmap = new Bitmap(32, 32, System.Drawing.Imaging.PixelFormat.Format32bppArgb);
        using var g = Graphics.FromImage(bitmap);
        g.SmoothingMode = SmoothingMode.AntiAlias;
        g.InterpolationMode = InterpolationMode.HighQualityBicubic;
        var file = Path.Combine(AppContext.BaseDirectory, "assets", "tray-32.png");
        if (File.Exists(file))
        {
            using var basis = Image.FromFile(file);
            g.DrawImage(basis, 0, 0, 32, 32);
        }
        else
        {
            using var fill = new SolidBrush(Color.FromArgb(28, 34, 56));
            g.FillRectangle(fill, 0, 0, 32, 32);
        }
        if (dot.IsEmpty) return bitmap;
        using (var rim = new SolidBrush(Color.FromArgb(20, 24, 40))) g.FillEllipse(rim, 13, 13, 19, 19);
        using (var fill = new SolidBrush(dot)) g.FillEllipse(fill, 15, 15, 16, 16);
        if (mark != "")
        {
            using var font = new Font("Segoe UI", 11, FontStyle.Bold, GraphicsUnit.Pixel);
            using var white = new SolidBrush(Color.White);
            var size = g.MeasureString(mark, font);
            g.DrawString(mark, font, white, 23 - size.Width / 2, 23 - size.Height / 2);
        }
        return bitmap;
    }
}
