# nottee

Automatic transcripts of your Google Meet calls, kept on your own computer.

nottee reads the live captions Google Meet already shows in your browser tab and
saves them, with speaker names and timestamps, as a Markdown file per meeting.
No bot joins the call, no audio is recorded, and nothing leaves your machine
unless you choose to sync to Google Drive.

That is **Captions** mode. There is a second mode, **Recording**, which records
the call on your computer, transcribes it with Whisper and recognises speakers
by voice. It is optional and described [further down](#recording-mode-v2).

```
 Chrome / Brave / Firefox                     your computer
┌──────────────────────────┐   127.0.0.1    ┌───────────────────────────────┐
│ Google Meet tab          │ ─────────────▶ │ nottee hub (Node.js)          │
│  └ nottee extension      │   :4317        │  ├ data/transcripts/*.md      │──▶ Google Drive (optional)
│    reads live captions   │                │  ├ web GUI  http://127.0.0.1:4317
└──────────────────────────┘                │  └ MCP server ──▶ Claude      │
                                            └───────────────────────────────┘
```

## Quick start

You need [Node.js](https://nodejs.org) 20 or newer. There is nothing to `npm install`.

1. **Start the hub.** Double-click `start-nottee.cmd` (or run `npm start`). The
   web GUI opens at <http://127.0.0.1:4317>. Keep the window open during meetings.
2. **Install the extension** in each browser you use for Meet (see below).
3. **Join a Google Meet.** nottee switches captions on, shows a short
   "nottee is capturing" note in the tab, and the transcript appears in the web
   GUI while people talk. When you leave, the meeting is saved to
   `data/transcripts/`.

The Setup page in the web GUI shows the exact folders to pick and whether each
browser's extension has checked in.

### Chrome and Brave

1. Open `chrome://extensions` (Brave: `brave://extensions`).
2. Switch on **Developer mode**.
3. **Load unpacked** and pick the folder `extension/chromium`.
4. Pin nottee to the toolbar.

### Firefox

1. Open `about:debugging#/runtime/this-firefox`.
2. **Load Temporary Add-on** and pick `extension/firefox/manifest.json`.
3. Click the nottee toolbar button once; if it shows "Allow nottee to read Meet
   captions", click it.

Firefox removes temporary add-ons when it restarts. To install it for good,
either

- sign it yourself (free, stays private): zip the contents of
  `extension/firefox`, upload it at <https://addons.mozilla.org/developers/> as
  an add-on distributed "On your own", and install the signed `.xpi` you get
  back; or
- use Firefox Developer Edition, Nightly or ESR, set
  `xpinstall.signatures.required` to `false` in `about:config`, and install the
  zip from `about:addons`.

## Where the transcripts go

| Destination | How |
| --- | --- |
| **This computer** | Always. `data/transcripts/<date> <time> <title>.md`, plus the raw record in `data/meetings/*.json`. Change the folder in Settings. |
| **Google Drive, the easy way** | In Settings, set "Also copy finished transcripts to" to a folder inside Google Drive for desktop (for example `G:\My Drive\nottee`). Drive syncs it like any other file. Works the same with OneDrive or Dropbox. |
| **Google Drive, via the API** | In Settings, under Google Drive: paste the client ID and secret of your own Google Cloud OAuth client (type "Desktop app", Drive API enabled), then Connect. nottee uploads each finished meeting as a Markdown file or a Google Doc. It asks only for the `drive.file` scope, so it can see nothing in your Drive except the files it created. |
| **Claude** | Add the MCP server (below), or let Claude read the Drive folder through its Google Drive connector. |

### Claude

nottee ships a small MCP server with three tools: `list_meetings`,
`search_transcripts` and `get_transcript`. In the Claude desktop app open
Settings → Developer → Edit Config and add (the Settings page of the web GUI
shows this block with your real paths filled in):

```json
{
  "mcpServers": {
    "nottee": { "command": "node", "args": ["X:\\me\\Code\\nottee\\mcp\\server.js"] }
  }
}
```

Restart Claude, then ask things like "what did we decide about the budget in
yesterday's meeting?". The MCP server reads the files directly, so the hub does
not have to be running.

## The web GUI

- Every meeting, newest first, with a live marker on the one in progress.
- Search across everything that was said.
- A "who spoke when" strip per meeting; click a segment to jump to that moment.
- Click the title to rename a meeting. Click a speaker in the legend to rename
  them (useful for "You" and for people Meet labels oddly).
- Copy, download as Markdown / text / SRT / JSON, send to Drive, delete
  (deleted meetings move to `data/trash/`, nothing is erased).

## The Windows app

`app\dist\nottee.exe` runs nottee without a terminal window. It starts the hub
in the background, shows the same web GUI in its own window, and keeps an icon
in the tray (next to the clock). Meetings are captured and recorded whether
the window is open or not. The browser extension is unchanged.

Build it once (needs the [.NET 10 SDK](https://dotnet.microsoft.com/download);
the first build downloads about 1.2 GB of build packages from nuget.org into
`app\.packages`):

```
app\build.cmd
```

Then start `app\dist\nottee.exe`. Stop a hub that runs in a terminal first:
the app uses a hub that is already running, but then cannot restart it.

- **Closing the window does not stop nottee.** It hides to the tray. Click the
  tray icon to bring the window back.
- **The tray icon shows the state** with a dot: red while recording, blue
  while transcribing, green while capturing captions, amber when something
  needs a look (a missing sound source, the recording engine not running),
  grey when the hub is not running. No dot means ready. The tooltip says the
  same in words, and a notification appears when a recording starts or stops.
- **Right-click the tray icon** for: Open nottee, Stop the recording, Start at
  login, Open the log folder, Quit.
- **Start at login** is off until you tick it. It adds one entry for your
  Windows user that starts nottee with only the tray icon. Untick it to remove
  the entry.
- **Quit** ends nottee. A running recording is closed properly first, and the
  audio up to that moment is kept.
- If the hub stops unexpectedly the app starts it again. After five stops in
  five minutes it gives up and says why.
- Links that leave nottee (the Google sign-in for Drive, a meeting link) open
  in your normal browser.

Logs and the window's browser cache are in `%LOCALAPPDATA%\nottee`. The app
must stay inside the nottee folder: it looks for `server\index.js` above its
own location. If you move the folder while "Start at login" is on, untick it
and tick it again. Without the app, a shortcut to `start-nottee.cmd` in the
`shell:startup` folder still starts the hub in a terminal window.

If the hub is not running during a meeting you lose nothing: the extension
keeps the meeting in the browser and hands it over the next time the hub is up.
The extension popup can also download any recent transcript directly.

## Recording mode (v2)

Captions mode, described above, reads what Meet's captions show. Recording
mode does not depend on them: nottee records the call on this computer,
transcribes it with Whisper, and learns to recognise the people in it by
voice. Both modes live in the same window. The switch is at the top left
(**Captions | Recording**), you can flip it at any time, and neither mode loses
anything: a meeting keeps its captions and its recording side by side.

What Recording mode does:

- **Records both sides** as two separate tracks: your microphone, and
  everything the computer plays (the other people). A track that is missing,
  silent or lost is shown as a warning at once, in red, never passed over.
- **Transcribes when the meeting ends**, on your graphics card. By default the
  whole transcript is written **in English, whatever was spoken**, which suits
  meetings that mix English and Malayalam. Settings has the alternative ("as
  spoken") and a fixed language.
- **Removes loudspeaker echo.** If you listen through loudspeakers, your
  microphone also hears the others. nottee subtracts them from your track so
  nobody's words appear twice.
- **Splits the others into speakers** ("Speaker 1", "Speaker 2") and shows
  them on a two-lane waveform: you on top, the others below, coloured by
  speaker. Click anywhere to listen.
- **Learns voices.** Click a speaker, give a name once, and that person is
  recognised in later meetings. You confirm or reject what nottee proposes
  with one click, and each answer makes the next result better. The names
  Meet's captions showed are offered as hints.

### Set it up (once)

You need Windows 10 or 11, an NVIDIA graphics card with a current driver, and
[Python 3.11 (64-bit)](https://www.python.org/downloads/release/python-3119/).
Without a usable NVIDIA card it still works, but Whisper then runs on the
processor and is much slower.

1. Double-click `engine\setup.cmd`. It creates a Python environment in
   `engine\.venv`, downloads the pinned packages (about 1.5 GB, about 3 GB on
   disk) and then tells you the size of the models (1.53 GB for Whisper
   medium, 33 MB for the speaker models) and asks before downloading them to
   `data\models`. It stops with a message if Python 3.11 or the NVIDIA driver
   is missing. Nothing is installed outside the nottee folder.
2. Start nottee and click **Recording** at the top left. The recording engine
   starts by itself; the Setup page shows whether it found the graphics card
   and the models.
3. On the Setup page, pick your microphone and output device (or leave the
   Windows defaults), press **Show live levels** and talk, and make a
   **Test recording** to hear both tracks.

To check the PC in detail first, `engine\preflight.cmd` runs a one-time test
of capture, Whisper and the speaker models and writes
`engine\preflight-report.md`. `engine\preflight.cmd --help` lists its options.

### Use it

- **Google Meet:** join as usual. Recording starts when you join and stops
  when you leave; the red dot, the timer and the two level meters at the top
  left show it. The browser tab is titled "● REC nottee" while it runs.
  Meet's live captions stay the live view during the call.
- **Any other call:** press **Record now**, give it a name, and press **Stop
  recording** at the end.
- **Afterwards:** the transcript appears a little after the meeting ends
  (on the test PC a one-minute meeting takes about 15 seconds and a
  simulated one-hour meeting took 9 minutes; the progress is shown).
  Open the meeting, click a speaker to name them, use **Correct** / **Not
  them** on what nottee recognised, and press **Finished labelling** when the
  names are right.

- **If a transcription stops moving:** the progress bar shows "No progress
  for N minutes" after 2 minutes. **Restart transcription** ends that run and
  starts from the beginning; **Stop** ends it and keeps the recording for
  later. Left alone, nottee ends a run that has not moved for 20 minutes and
  tries once more by itself. The recording is kept in every case. Switching
  to Captions while a meeting is being transcribed interrupts it; it starts
  again when you switch back to Recording.
- **Meet's captions next to the transcript:** when the meeting also had
  captions, each transcript line shows the caption Meet displayed at that
  moment, and the text being said appears under the waveform while it plays.
  The buttons above the transcript switch between both, the transcript alone
  and the captions alone. Captions are placed about a second late, because
  Meet shows them after the words.
- **Check a line by ear:** listen to a line and say which text is closer to
  what was said: **Whisper closer**, **Meet closer**, or **edit** to type it
  yourself. The count of each is shown above the transcript. Your text is
  what the transcript, search and exports then show; Whisper's and Meet's
  versions are kept with it. These checked lines are the material for
  training the model on your voices later (planned as v3, not built).
- **Names Whisper should know:** Settings has a list of names and words, and
  the names in People and in Meet's captions are added on their own, so
  Whisper spells them your way.
- **Trim the meeting:** the waveform works like the one in an audio editor.
  Drag over a part to select it, then **Cut selection** (or Delete) takes it
  out, and **Keep only selection** takes out everything before and after it.
  **Cut silences** marks every stretch where both tracks stay quiet. A cut
  shows hatched in red; drag its edge to adjust it, or click it and press
  **Restore** to bring it back. Undo and Redo work on all of this, and
  nothing is stored until you press **Save trim**. Trimming never changes
  the recording: a cut is only a pair of times kept with the meeting.
  Playback skips the cuts, and the lines inside them leave the transcript,
  search, the downloads, Drive and Claude. In the reader they stay visible,
  struck through, until you hide them.

- **Hear one line again and again:** the round ▶ button next to every line
  plays only that line, in a loop, until you press it again, press Space, or
  move the playhead somewhere else. The time above it plays on from there.
- **The waveform stays in view:** while you scroll through the transcript,
  the waveform and the play controls stay at the top of the page.
- **If the transcription process crashes:** nottee tries once more by
  itself. If that fails too, the message says at which step and percentage
  it died, and what the process last wrote is kept in `transcribe.log` in
  the meeting's audio folder. The recording is not affected.

Keyboard in a recorded meeting: Space plays and pauses from anywhere on the
page, also when a button has the focus (with a selection it plays the
selection), the left and right arrows move 5 seconds (1 second with
Shift), up and down jump between lines, N names the speaker of the current
line, W, M and E check the line being played (Whisper closer, Meet closer,
edit). For trimming: I and O set the start and the end of the selection where
the playhead is, Delete cuts the selection, Esc clears it, plus and minus
zoom (or Ctrl with the mouse wheel; Shift with the wheel scrolls), Ctrl+Z and
Ctrl+Y undo and redo, Ctrl+S saves the trim.

### Your audio and voiceprints

- Recordings are in `data\audio`, one folder per meeting. Until you press
  **Finished labelling** they are kept lossless and nothing is removed.
- After that, Settings decides: **Keep all compressed** (default, about 15 MB
  per hour), keep all lossless (about 115 MB per hour), or delete after 30 or
  7 days. The transcript always stays.
- A voiceprint is biometric data. It is stored in `data\people` on this
  computer, is never part of the Google Drive upload or anything else that
  leaves the machine, and **People → Delete person and voice data** removes
  it completely.
- Only the Markdown transcript is ever uploaded to Drive, as before.
- Recording other people needs their knowledge, and in many places their
  consent. Say that you are recording.

### What has been tested, and what has not

Tested on this project's target PC (Windows 10, GTX 1080 Ti):

- Whisper medium runs on the graphics card with CUDA 12 and cuDNN 9.10.2.
- Recording through the real Windows loopback device, and the whole chain
  from recording to a labelled transcript, on **simulated meetings** made
  from Windows' built-in voices: every sentence transcribed on the right
  track, loudspeaker echo removed, two voices told apart and recognised in a
  second meeting. `npm run test:v2-real` repeats this.

Not tested yet, so treat as unknown until you have tried it:

- A real Google Meet call recorded from start to end.
- Your real microphone in your room, and echo removal with your real
  loudspeakers (so far only a simulated room).
- Malayalam in real meetings. One real 30-second sample was translated to
  fluent English; that is encouraging, not a measurement.
- Recognition of real people across real meetings, and long meetings (clock
  drift between the two tracks over hours).
- Several people sharing one remote microphone, and people talking over each
  other: expect mistakes there, and correct them by hand.

Everything the computer plays is recorded, including notification sounds and
music. Recording only the browser's sound is not built.

To remove Recording mode completely: switch to Captions, then delete
`engine\.venv`, `data\models`, `data\audio` and `data\people`.

## What to know before relying on it

- **It needs captions.** nottee captures exactly what Meet's captions show. It
  switches them on for you; if you switch them off, capture pauses. Set the
  caption language in Meet (the gear icon in the captions bar) to the language
  being spoken.
- **Your tab has to stay open.** The transcript covers the time you are in the
  call in that browser tab. Reloading the tab or rejoining within ten minutes
  continues the same transcript.
- **Meet's page can change.** nottee depends on how Google builds the Meet
  page. Everything that depends on it is in one block (`MEET`) at the top of
  `extension/src/content.js`. If capture stops working after a Meet update,
  that is the place to look; `test/e2e/mock-meet.html` models the structure.
- **Tell people.** Recording or transcribing a conversation without the other
  participants knowing is illegal in some places and unwelcome in most. Say
  that you are taking a transcript.
- **Local only.** The hub listens on 127.0.0.1 and refuses requests from other
  websites. Transcripts and settings (including a Google refresh token, if you
  connect Drive) are plain files in this folder; `.gitignore` keeps them out of
  git.

## Troubleshooting

| What you see | What to do |
| --- | --- |
| Popup says the hub is not running | Start `start-nottee.cmd`. Waiting meetings are delivered automatically. |
| Yellow note "captions are off" in the Meet tab | Press `C` in Meet. nottee could not switch captions on by itself. |
| Meeting appears but stays empty | Captions are on but in the wrong language, or Meet changed its page (see above). |
| Speaker shows as "You" | Set your name in Settings, or click the speaker in the legend to rename. |
| Nothing happens in Firefox | Open the popup and grant access; reload the Meet tab. |
| Port 4317 is taken | Set `"port"` in `nottee.config.json` and the same address in the extension popup. |

## Development

```
npm run build:ext    # copy extension/src into extension/chromium and extension/firefox
npm test             # hub, Drive flow (against a local stand-in), MCP server; and, when
                     # engine\.venv exists, v2 with fake audio devices and stand-in models
npm run test:v2-real # v2 end to end with the real Whisper and speaker models (needs the GPU setup)
npm run test:e2e     # real Chromium + extension + hub against a simulated Meet page
                     # (needs: npm i -D playwright && npx playwright install chromium)
```

```
server/      hub: index.js (HTTP + API), store.js (files), format.js, drive.js, public/ (web GUI)
             v2.js and v2view.js are the Recording mode; public/v2.js is its GUI
extension/   src/ (shared code), manifest.*.json, chromium/ and firefox/ (built, ready to load)
mcp/         MCP server for Claude
test/        hub tests and the end-to-end harness
engine/      v2 (Python): nottee_engine/ (recorder, Whisper, echo removal, speakers, voiceprints),
             setup.cmd, preflight.cmd, preflight.py, pinned requirements
docs/        RESEARCH.md: how Carly does it, the options, and why nottee is built this way
             PLAN-v2.md: the plan for local recording, Whisper and speaker recognition
```

Edit files in `extension/src`, run `npm run build:ext`, then reload the
extension in the browser.
