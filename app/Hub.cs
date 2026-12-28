using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Net.Http;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;

namespace Nottee;

// Setup: the hub answers and is installing the recording engine.
public enum HubKind { Starting, Down, Problem, Recording, Transcribing, Idle, Setup }

// What the tray icon and the window show. Built from the hub's own answers
// (/api/health and /api/v2/status); the app keeps no state of its own.
public sealed record HubStatus(HubKind Kind, string Headline, string Detail, bool Recording, string Title, bool Warned)
{
    public static readonly HubStatus Starting = new(HubKind.Starting, "nottee is starting", "", false, "", false);
    // The meeting being recorded, so that one recording is announced once.
    public string RecordingId { get; init; } = "";
    // The recorder's warnings, one per line: its code, a tab, its text.
    public string Warnings { get; init; } = "";
    // The owner's choices for the time of a recording (Settings, Appearance).
    public bool Shrink { get; init; } = true;
    public string MarkKey { get; init; } = "";
    // True for every status the hub itself gave.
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
    // One status request without an answer says little (a busy moment, a slow
    // disk): only this many in a row count as "not answering".
    private const int MissesBeforeDown = 3;
    private int _misses;
    private volatile bool _startAgain;
    private string _loopError = "";

    public HubStatus Status { get; private set; } = HubStatus.Starting;
    public bool Owned { get; private set; }
    public event Action<HubStatus>? Changed;
    // The hub ended because the owner clicked "Update now": an
    // installer waits for this app to end, and starts it again afterwards.
    public event Action? UpdateWaits;
    // A newer version is downloaded and waits for the owner's click.
    public event Action<string>? UpdateReady;
    // UPDATE_EXIT in server/updates.js.
    private const int UpdateExit = 75;
    private bool _updating;
    private string _toldUpdate = "";

    public Hub(Paths paths, Log log)
    {
        _paths = paths;
        _log = log;
        _hubLog = new Log(paths.LogDir, "hub.log");
        // The hub is on this computer: a proxy set in Windows must not get the requests.
        _http = new HttpClient(new SocketsHttpHandler { UseProxy = false }) { BaseAddress = new Uri(paths.BaseUrl), Timeout = TimeSpan.FromSeconds(4) };
    }

    public void Start() => _ = Task.Run(RunAsync);

    private async Task RunAsync()
    {
        try
        {
            if (_paths.Problem != "")
            {
                _failure = _paths.Problem;
                _gaveUp = true;
            }
            else if (await ReadAsync() is var already && already.Up)
            {
                _log.Write("a hub already answers on " + _paths.BaseUrl + ": using it, not starting another");
                Set(already);
            }
            else if (already.Detail == OtherNottee(_paths.Port))
            {
                // Both editions on one PC: the second must not fight for the port.
                _failure = "Another nottee is already running on this PC, for example the one installed without the Microsoft Store. Quit it from its icon next to the clock, then press Start again.";
                _gaveUp = true;
            }
            else
            {
                Launch();
            }
        }
        catch (Exception ex) { _log.Write("status loop: the start failed: " + ex); }

        // The loop runs until Quit. Whatever goes wrong in one round is
        // written to the log and the next round is tried: a loop that ended
        // would leave the tray icon on its last state for ever.
        while (!_stop.IsCancellationRequested)
        {
            try { await Task.Delay(1500, _stop.Token); } catch (OperationCanceledException) { break; }
            try
            {
                await PollAsync();
                _loopError = "";
            }
            catch (Exception ex)
            {
                if (_stop.IsCancellationRequested) break;
                if (ex.Message != _loopError) _log.Write("status loop: " + ex);
                _loopError = ex.Message;
            }
        }
    }

    private async Task PollAsync()
    {
        if (_updating) return;
        if (_startAgain)
        {
            _startAgain = false;
            _starts.Clear();
            _failure = "";
            _gaveUp = _paths.Problem != "";
            if (_gaveUp) _failure = _paths.Problem;
            _misses = 0;
            await EndHungAsync();
        }

        var status = await ReadAsync();
        if (status.Up) { _misses = 0; Set(status); return; }
        if (_misses < MissesBeforeDown) _misses++;

        if (_gaveUp) { Set(new HubStatus(HubKind.Down, "nottee is not running", _failure, false, "", true)); return; }
        var child = _child;
        if (child != null && !child.HasExited)
        {
            // A hub that answered before: a few missed answers in a row.
            // A hub that is still starting: half a minute.
            var down = Status.Up ? _misses >= MissesBeforeDown : DateTime.UtcNow - _launchedAt > TimeSpan.FromSeconds(30);
            if (down) Set(new HubStatus(HubKind.Down, "nottee is not answering", "The hub is running but does not answer. Waiting for it.", false, "", true));
            return;
        }
        // A hub this app did not start, which answered before: the same few
        // missed answers before it counts as gone and one is started here.
        if (child == null && Status.Up && _misses < MissesBeforeDown) return;
        var update = false;
        try { update = child != null && child.ExitCode == UpdateExit; } catch { }
        if (child != null) NoteExit(child);
        if (update && !_quitting)
        {
            _updating = true;
            _log.Write("the hub left for an update: quitting, the installer starts nottee again");
            UpdateWaits?.Invoke();
            return;
        }
        if (!_quitting) Relaunch();
    }

    // "Start again" while the hub runs but does not answer: the hub is asked
    // to leave (its input is closed, which also closes a recording properly)
    // and ended if it does not. Only a hub this app started; one that was
    // already running is never stopped from here.
    private async Task EndHungAsync()
    {
        var child = _child;
        if (child == null || !Owned) return;
        try
        {
            if (child.HasExited) return;
            // A hub started a moment ago is not hung, and neither is one that answers.
            if (DateTime.UtcNow - _launchedAt < TimeSpan.FromSeconds(30)) return;
            if ((await ReadAsync()).Up) return;
            _log.Write($"start again: hub process {child.Id} does not answer: asking it to leave");
            try { child.StandardInput.Close(); } catch { }
            using var wait = CancellationTokenSource.CreateLinkedTokenSource(_stop.Token);
            wait.CancelAfter(TimeSpan.FromSeconds(5));
            try { await child.WaitForExitAsync(wait.Token); } catch (OperationCanceledException) { }
            if (_quitting || child.HasExited) return;
            _log.Write("start again: the hub did not leave within 5 seconds: ending it");
            child.Kill(true);
        }
        catch (Exception ex) { _log.Write("start again: " + ex.Message); }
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

    // The status loop does the work on its next round (see PollAsync), so
    // that only one thread changes the hub's process and counters.
    public void StartAgain()
    {
        _startAgain = true;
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

    private static string OtherNottee(int port) => $"A program answers on port {port} that is not this user's nottee (it does not hold nottee's key).";

    private async Task<HubStatus> ReadAsync()
    {
        try
        {
            // The hub answers only to who holds its key, and with the key it
            // can be told from another program that took the port: only the
            // real one can sign a number made up for this question.
            var key = _paths.ReadKey();
            _http.DefaultRequestHeaders.Remove("X-Nottee-Key");
            if (key != "") _http.DefaultRequestHeaders.Add("X-Nottee-Key", key);
            var nonce = Convert.ToHexString(RandomNumberGenerator.GetBytes(16)).ToLowerInvariant();
            using var health = JsonDocument.Parse(await _http.GetStringAsync("/api/health?nonce=" + nonce, _stop.Token));
            if (Text(health.RootElement, "name") != "nottee")
                return new HubStatus(HubKind.Down, "nottee is not running", $"Another program answers on port {_paths.Port}.", false, "", true);
            var proof = key == "" ? "" : Convert.ToHexString(HMACSHA256.HashData(Encoding.UTF8.GetBytes(key), Encoding.UTF8.GetBytes(nonce))).ToLowerInvariant();
            if (proof == "" || Text(health.RootElement, "proof") != proof)
                return new HubStatus(HubKind.Down, "nottee is not running", OtherNottee(_paths.Port), false, "", true);
            var ready = Text(health.RootElement, "updateReady");
            if (ready != "" && ready != _toldUpdate)
            {
                _toldUpdate = ready;
                UpdateReady?.Invoke(ready);
            }
            using var v2 = JsonDocument.Parse(await _http.GetStringAsync("/api/v2/status", _stop.Token));
            var status = Describe(v2.RootElement);
            if (v2.RootElement.TryGetProperty("window", out var choices))
                status = status with { Shrink = Text(choices, "recording") != "whole", MarkKey = Text(choices, "markKey") };
            // Never silently: with the window closed, the tray icon says when a
            // meeting is not recorded because the browser is not connected.
            if (status.Kind == HubKind.Idle)
            {
                if (Text(health.RootElement, "unpairedPush") != "")
                    return new HubStatus(HubKind.Problem, "A meeting is not recorded", "A browser that is not connected to nottee tried to hand over a meeting. Click the nottee button in that browser and press Connect.", false, "", true);
                if (health.RootElement.TryGetProperty("pairedExtensions", out var count) && count.ValueKind == JsonValueKind.Number && count.GetInt32() == 0)
                    return new HubStatus(HubKind.Problem, "No browser is connected", "Meetings are not recorded until a browser is connected to nottee. Open nottee, Settings.", false, "", true);
                if (health.RootElement.TryGetProperty("updatePercent", out var got) && got.ValueKind == JsonValueKind.Number && got.GetInt32() >= 0)
                    return status with { Headline = $"{status.Headline}. Downloading an update, {got.GetInt32()}%" };
            }
            return status;
        }
        catch (Exception)
        {
            return new HubStatus(HubKind.Down, "nottee is not running", "", false, "", true);
        }
    }

    private static HubStatus Describe(JsonElement v2)
    {
        if (v2.TryGetProperty("recording", out var rec) && rec.ValueKind == JsonValueKind.Object)
        {
            var title = Text(rec, "title");
            var id = Text(rec, "meetingId");
            var warnings = new List<string>();
            if (rec.TryGetProperty("status", out var st) && st.ValueKind == JsonValueKind.Object
                && st.TryGetProperty("warnings", out var w) && w.ValueKind == JsonValueKind.Array)
            {
                foreach (var item in w.EnumerateArray())
                {
                    var text = OneLine(Text(item, "text"));
                    var code = OneLine(Text(item, "code"));
                    warnings.Add((code == "" ? text : code) + "\t" + text);
                }
            }
            var named = title == "" ? "Recording" : $"Recording \"{Short(title)}\"";
            return warnings.Count > 0
                ? new HubStatus(HubKind.Recording, named + ", with a warning", "A sound source is missing or silent. Open nottee to see which.", true, title, true) { RecordingId = id, Warnings = string.Join("\n", warnings) }
                : new HubStatus(HubKind.Recording, named, "", true, title, false) { RecordingId = id };
        }

        if (v2.TryGetProperty("engine", out var engine))
        {
            var state = Text(engine, "state");
            if (state == "setup")
            {
                // The same number as the bar in the window; none while nobody knows it.
                var part = "";
                if (v2.TryGetProperty("setup", out var setup) && setup.ValueKind == JsonValueKind.Object && setup.TryGetProperty("progress", out var at) && at.ValueKind == JsonValueKind.Object
                    && at.TryGetProperty("fraction", out var share) && share.TryGetDouble(out var done))
                    part = $", {(int)Math.Round(done * 100)}%";
                return new HubStatus(HubKind.Setup, "Setting up the recording engine" + part, "Nothing is recorded until the setup has finished.", false, "", false);
            }
            if (state == "failed" || state == "missing")
            {
                var error = Text(engine, "error");
                return new HubStatus(HubKind.Problem, "Nothing can be recorded",
                    state == "missing" ? "The recording engine is not installed. Open nottee, Settings." : "The recording engine is not running. " + error, false, "", true);
            }
        }

        if (v2.TryGetProperty("jobs", out var jobs) && jobs.ValueKind == JsonValueKind.Array && jobs.GetArrayLength() > 0)
        {
            var first = jobs[0];
            var percent = first.TryGetProperty("progress", out var p) && p.TryGetDouble(out var value) ? (int)Math.Round(value * 100) : 0;
            var more = jobs.GetArrayLength() > 1 ? $", {jobs.GetArrayLength() - 1} more waiting" : "";
            return new HubStatus(HubKind.Transcribing, $"Transcribing, {percent}%{more}", Text(first, "step"), false, "", false);
        }

        return new HubStatus(HubKind.Idle, "Ready to record", "", false, "", false);
    }

    private static string Text(JsonElement element, string name) =>
        element.ValueKind == JsonValueKind.Object && element.TryGetProperty(name, out var value) && value.ValueKind == JsonValueKind.String ? value.GetString() ?? "" : "";

    private static string OneLine(string text) => text.Replace('\n', ' ').Replace('\r', ' ').Replace('\t', ' ').Trim();

    private static string Short(string text) => text.Length > 40 ? text[..39] + "…" : text;

    // An address that lets the default browser in, once ("" when the hub
    // does not give one).
    public async Task<string> EnterUrlAsync()
    {
        try
        {
            using var content = new StringContent("{}", Encoding.UTF8, "application/json");
            using var res = await _http.PostAsync("/api/enter-code", content);
            if (!res.IsSuccessStatusCode) return "";
            using var answer = JsonDocument.Parse(await res.Content.ReadAsStringAsync());
            var url = Text(answer.RootElement, "url");
            return url.StartsWith(_paths.BaseUrl + "/enter?code=", StringComparison.Ordinal) ? url : "";
        }
        catch { return ""; }
    }

    public async Task<string> MarkMomentAsync()
    {
        try
        {
            using var content = new StringContent("{}", Encoding.UTF8, "application/json");
            using var res = await _http.PostAsync("/api/v2/record/mark", content);
            return res.IsSuccessStatusCode ? "" : $"The moment could not be marked (answer {(int)res.StatusCode}).";
        }
        catch (Exception ex) { return "The moment could not be marked: " + ex.Message; }
    }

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
