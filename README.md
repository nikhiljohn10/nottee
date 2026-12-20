# nottee

Automatic transcripts of your Google Meet calls, kept on your own computer.

nottee reads the live captions Google Meet already shows in your browser tab and
saves them, with speaker names and timestamps, as a Markdown file per meeting.
No bot joins the call, no audio is recorded, and nothing leaves your machine
unless you choose to sync to Google Drive.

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

## Start nottee with Windows

Press `Win+R`, type `shell:startup`, and put a shortcut to `start-nottee.cmd`
in the folder that opens. The hub then starts each time you sign in.

If the hub is not running during a meeting you lose nothing: the extension
keeps the meeting in the browser and hands it over the next time the hub is up.
The extension popup can also download any recent transcript directly.

## Run the pre-flight (v2, optional)

nottee v2 will record your microphone and the computer's sound itself,
transcribe with Whisper on the graphics card, and recognise speakers. It is
not built yet. The pre-flight is a one-time test that shows whether this PC
can do it. It changes nothing in the nottee described above, which keeps
working whether or not you run it.

You need Windows 10 or 11, an NVIDIA graphics card with a current driver, and
[Python 3.11 (64-bit)](https://www.python.org/downloads/release/python-3119/).
Other Python versions are not used.

1. **Set up.** Double-click `engine\setup.cmd`. It creates a Python
   environment in `engine\.venv` and downloads the pinned packages into it:
   about 1.5 GB of downloads, about 3 GB on disk. It stops with a message if
   Python 3.11 or the NVIDIA driver is missing. Nothing is installed outside
   the `engine` folder.
2. **Prepare.** Have something ready that plays speech on this PC (a video or
   a podcast in a language you use in meetings), and your usual microphone
   and headphones or loudspeakers connected.
3. **Run.** Double-click `engine\preflight.cmd` and follow the prompts. It
   - lists your microphones and output devices,
   - records 30 seconds from the default microphone and the default output
     at the same time, plays both recordings back and asks whether you could
     hear each one,
   - tells you the size of the models (1.53 GB for Whisper medium, 33 MB for
     the speaker models) and asks before downloading them to `data\models`,
   - runs Whisper on the graphics card in two modes and the speaker models
     on the processor, and measures how fast they are.
4. **Read the result.** Everything is in `engine\preflight-report.md`. The
   summary at the top marks each check OK, PROBLEM or NOT RUN. Read the
   transcripts in it: whether the text is good enough is your call.

The whole run takes about ten minutes plus the download time. The test
recordings stay in `engine\preflight-out` and are never uploaded; delete the
folder when you are done. To force a language instead of automatic detection,
run `engine\preflight.cmd --language en` (or `hi`, `ml`, ...) from a terminal.
`engine\preflight.cmd --help` lists the other options, for example
`--skip-audio` to reuse the last recording.

To remove everything the pre-flight installed, delete `engine\.venv`,
`engine\preflight-out` and `data\models`.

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
npm test             # hub, Drive flow (against a local stand-in), MCP server
npm run test:e2e     # real Chromium + extension + hub against a simulated Meet page
                     # (needs: npm i -D playwright && npx playwright install chromium)
```

```
server/      hub: index.js (HTTP + API), store.js (files), format.js, drive.js, public/ (web GUI)
extension/   src/ (shared code), manifest.*.json, chromium/ and firefox/ (built, ready to load)
mcp/         MCP server for Claude
test/        hub tests and the end-to-end harness
engine/      v2 pre-flight (Python): setup.cmd, preflight.cmd, preflight.py, pinned requirements
docs/        RESEARCH.md: how Carly does it, the options, and why nottee is built this way
             PLAN-v2.md: the plan for local recording, Whisper and speaker recognition
```

Edit files in `extension/src`, run `npm run build:ext`, then reload the
extension in the browser.
