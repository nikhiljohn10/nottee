using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Net.Http;
using System.Text;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;

namespace Nottee;

public enum HubKind { Starting, Down, Problem, Recording, Transcribing, Captions, Idle }

// What the tray icon and the window show. Built from the hub's own answers
// (/api/health and /api/v2/status); the app keeps no state of its own.
public sealed record HubStatus(HubKind Kind, string Headline, string Detail, bool Recording, string Title, bool Warned)
{
    public static readonly HubStatus Starting = new(HubKind.Starting, "nottee is starting", "", false, "", false);
    public bool Up => Kind != HubKind.Starting && Kind != HubKind.Down;
}

// Runs the hub (node server\index.js --managed) as a hidden child process and
// asks it for its state. The hub keeps doing all the work: capture, recording,
// transcription. If a hub already answers on the port, that one is used and
// left alone on quit.
public sealed class Hub
{
    private readonly Paths _paths;
    private readonly Log _log;
    private readonly Log _hubLog;
    private readonly HttpClient _http;
    private readonly CancellationTokenSource _stop = new();
    private readonly Queue<DateTime> _starts = new();
    private readonly List<string> _lastLines = new();
    private Process? _child;
    private bool _quitting;
    private bool _gaveUp;
    private string _failure = "";
    private DateTime _launchedAt = DateTime.UtcNow;

    public HubStatus Status { get; private set; } = HubStatus.Starting;
    public bool Owned { get; private set; }
    public event Action<HubStatus>? Changed;

    public Hub(Paths paths, Log log)
    {
        _paths = paths;
        _log = log;
        _hubLog = new Log(paths.LogDir, "hub.log");
        _http = new HttpClient { BaseAddress = new Uri(paths.BaseUrl), Timeout = TimeSpan.FromSeconds(4) };
    }

    public void Start() => _ = Task.Run(RunAsync);

    private async Task RunAsync()
    {
        if (_paths.Problem != "")
        {
            _failure = _paths.Problem;
            _gaveUp = true;
        }
        else if (await ReadAsync() is { Up: true } already)
        {
            _log.Write("a hub already answers on " + _paths.BaseUrl + ": using it, not starting another");
            Set(already);
        }
        else
        {
            Launch();
        }

        while (!_stop.IsCancellationRequested)
        {
            try { await Task.Delay(1500, _stop.Token); } catch (OperationCanceledException) { break; }
            var status = await ReadAsync();
            if (status.Up) { Set(status); continue; }

            if (_gaveUp) { Set(new HubStatus(HubKind.Down, "nottee is not running", _failure, false, "", true)); continue; }
            var child = _child;
            if (child != null && !child.HasExited)
            {
                // Still starting, or busy: keep the last answer for a moment.
                if (Status.Up || DateTime.UtcNow - _launchedAt > TimeSpan.FromSeconds(30)) Set(new HubStatus(HubKind.Down, "nottee is not answering", "The hub is running but does not answer. Waiting for it.", false, "", true));
                continue;
            }
            if (child != null) NoteExit(child);
            if (!_quitting) Relaunch();
        }
    }

    private void Launch()
    {
        try
        {
            var info = new ProcessStartInfo
            {
                FileName = _paths.Node,
                WorkingDirectory = _paths.Root,
                UseShellExecute = false,
                CreateNoWindow = true,
                RedirectStandardInput = true,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                StandardOutputEncoding = Encoding.UTF8,
                StandardErrorEncoding = Encoding.UTF8,
            };
            info.ArgumentList.Add(System.IO.Path.Combine("server", "index.js"));
            info.ArgumentList.Add("--managed");
            var child = new Process { StartInfo = info };
            child.OutputDataReceived += (_, e) => HubLine(e.Data);
            child.ErrorDataReceived += (_, e) => HubLine(e.Data);
            child.Start();
            child.BeginOutputReadLine();
            child.BeginErrorReadLine();
            _child = child;
            Owned = true;
            _starts.Enqueue(DateTime.UtcNow);
            _launchedAt = DateTime.UtcNow;
            _log.Write($"hub started, process {child.Id}");
            Set(HubStatus.Starting);
        }
        catch (Exception ex)
        {
            _failure = "The hub could not be started: " + ex.Message;
            _gaveUp = true;
            _log.Write(_failure);
        }
    }

    // A hub that keeps dying is not restarted for ever: five starts in five
    // minutes, then the tray icon says so and waits for "Start again".
    private void Relaunch()
    {
        while (_starts.Count > 0 && DateTime.UtcNow - _starts.Peek() > TimeSpan.FromMinutes(5)) _starts.Dequeue();
        if (_starts.Count >= 5)
        {
            _gaveUp = true;
            _failure = "The hub stopped five times within five minutes and was not started again. " + LastWords();
            _log.Write(_failure);
            return;
        }
        Set(new HubStatus(HubKind.Down, "nottee is restarting", "The hub stopped and is being started again. " + LastWords(), false, "", true));
        Launch();
    }

    public void StartAgain()
    {
        _starts.Clear();
        _failure = "";
        _gaveUp = _paths.Problem != "";
        if (_gaveUp) _failure = _paths.Problem;
        Set(HubStatus.Starting);
    }

    private void NoteExit(Process child)
    {
        try { _log.Write($"hub process {child.Id} ended with exit code {child.ExitCode}"); } catch { }
        try { child.Dispose(); } catch { }
        _child = null;
    }

    private void HubLine(string? line)
    {
        if (string.IsNullOrEmpty(line)) return;
        _hubLog.Write(line);
        lock (_lastLines)
        {
            _lastLines.Add(line);
            if (_lastLines.Count > 4) _lastLines.RemoveAt(0);
        }
    }

    private string LastWords()
    {
        lock (_lastLines)
        {
            if (_lastLines.Count == 0) return "";
            var text = string.Join(" | ", _lastLines);
            return "Its last output: " + (text.Length > 300 ? text[^300..] : text);
        }
    }

    private void Set(HubStatus status)
    {
        if (status == Status) return;
        Status = status;
        Changed?.Invoke(status);
    }

    private async Task<HubStatus> ReadAsync()
    {
        try
        {
            using var health = JsonDocument.Parse(await _http.GetStringAsync("/api/health", _stop.Token));
            if (Text(health.RootElement, "name") != "nottee")
                return new HubStatus(HubKind.Down, "nottee is not running", $"Another program answers on port {_paths.Port}.", false, "", true);
            using var v2 = JsonDocument.Parse(await _http.GetStringAsync("/api/v2/status", _stop.Token));
            return Describe(health.RootElement, v2.RootElement);
        }
        catch (Exception)
        {
            return new HubStatus(HubKind.Down, "nottee is not running", "", false, "", true);
        }
    }

    private static HubStatus Describe(JsonElement health, JsonElement v2)
    {
        var mode = Text(v2, "mode");
        var live = health.TryGetProperty("live", out var l) && l.TryGetInt32(out var count) ? count : 0;

        if (v2.TryGetProperty("recording", out var rec) && rec.ValueKind == JsonValueKind.Object)
        {
            var title = Text(rec, "title");
            var warnings = 0;
            if (rec.TryGetProperty("status", out var st) && st.ValueKind == JsonValueKind.Object
                && st.TryGetProperty("warnings", out var w) && w.ValueKind == JsonValueKind.Array) warnings = w.GetArrayLength();
            var named = title == "" ? "Recording" : $"Recording \"{Short(title)}\"";
            return warnings > 0
                ? new HubStatus(HubKind.Recording, named + ", with a warning", "A sound source is missing or silent. Open nottee to see which.", true, title, true)
                : new HubStatus(HubKind.Recording, named, "", true, title, false);
        }

        if (mode == "recording" && v2.TryGetProperty("engine", out var engine))
        {
            var state = Text(engine, "state");
            if (state == "failed" || state == "missing")
            {
                var error = Text(engine, "error");
                return new HubStatus(HubKind.Problem, "Recording mode is on, but nothing can be recorded",
                    state == "missing" ? "The recording engine is not installed. Open nottee, Setup." : "The recording engine is not running. " + error, false, "", true);
            }
        }

        if (v2.TryGetProperty("jobs", out var jobs) && jobs.ValueKind == JsonValueKind.Array && jobs.GetArrayLength() > 0)
        {
            var first = jobs[0];
            var percent = first.TryGetProperty("progress", out var p) && p.TryGetDouble(out var value) ? (int)Math.Round(value * 100) : 0;
            var more = jobs.GetArrayLength() > 1 ? $", {jobs.GetArrayLength() - 1} more waiting" : "";
            return new HubStatus(HubKind.Transcribing, $"Transcribing, {percent}%{more}", Text(first, "step"), false, "", false);
        }

        if (mode != "recording" && live > 0)
            return new HubStatus(HubKind.Captions, live == 1 ? "Capturing the captions of 1 meeting" : $"Capturing the captions of {live} meetings", "", false, "", false);

        return new HubStatus(HubKind.Idle, mode == "recording" ? "Ready to record (Recording mode)" : "Ready (Captions mode)", "", false, "", false);
    }

    private static string Text(JsonElement element, string name) =>
        element.ValueKind == JsonValueKind.Object && element.TryGetProperty(name, out var value) && value.ValueKind == JsonValueKind.String ? value.GetString() ?? "" : "";

    private static string Short(string text) => text.Length > 40 ? text[..39] + "…" : text;

    public async Task<string> StopRecordingAsync()
    {
        try
        {
            using var content = new StringContent("{}", Encoding.UTF8, "application/json");
            using var res = await _http.PostAsync("/api/v2/record/stop", content);
            return res.IsSuccessStatusCode ? "" : $"The recording could not be stopped (answer {(int)res.StatusCode}).";
        }
        catch (Exception ex) { return "The recording could not be stopped: " + ex.Message; }
    }

    // Quit: closing the hub's input makes it close a running recording and
    // leave by itself. Only a hub that does not leave in time is ended.
    public void Quit()
    {
        _quitting = true;
        _stop.Cancel();
        var child = _child;
        if (child == null || !Owned) return;
        try
        {
            if (child.HasExited) return;
            child.StandardInput.Close();
            if (!child.WaitForExit(10000))
            {
                _log.Write("the hub did not leave within 10 seconds: ending it");
                child.Kill(true);
            }
            else _log.Write($"hub left with exit code {child.ExitCode}");
        }
        catch (Exception ex) { _log.Write("quit: " + ex.Message); }
    }
}
