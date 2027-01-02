<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/img/readme/logo-dark.svg">
  <img src="docs/assets/img/readme/logo-light.svg" alt="nottee" height="88">
</picture>

### Google Meet, recorded and written down on your own PC

nottee records your calls, transcribes them with Whisper on your graphics card<br>
and learns who is speaking by voice. No bot joins the call.

[![Release](https://img.shields.io/github/v/release/nikhiljohn10/nottee?label=release&color=FFE14A&labelColor=1B2233)](https://github.com/nikhiljohn10/nottee/releases/latest)
[![CI](https://github.com/nikhiljohn10/nottee/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/nikhiljohn10/nottee/actions/workflows/ci.yml)
[![CodeQL](https://github.com/nikhiljohn10/nottee/actions/workflows/codeql.yml/badge.svg?branch=main)](https://github.com/nikhiljohn10/nottee/actions/workflows/codeql.yml)
[![Windows 10 and 11](https://img.shields.io/badge/Windows-10%20%7C%2011-2B4FD8?labelColor=1B2233)](#install)
[![Node.js 20 or newer](https://img.shields.io/badge/Node.js-20%2B-1F7A4A?labelColor=1B2233)](https://nodejs.org)
[![MIT licence](https://img.shields.io/github/license/nikhiljohn10/nottee?label=licence&color=C2327A&labelColor=1B2233)](LICENSE)

**[Download for Windows](https://github.com/nikhiljohn10/nottee/releases/latest)** &nbsp;·&nbsp;
[Microsoft Store](https://apps.microsoft.com/detail/9MX8C4Q7RPVR) &nbsp;·&nbsp;
[Add to Chrome](https://chromewebstore.google.com/detail/blobjoldhbdfnabdhljghmmimnhnkglk) &nbsp;·&nbsp;
[Edge](https://microsoftedge.microsoft.com/addons/detail/obooobmhjaajmhdkjkeagghkmfmphbdp) &nbsp;·&nbsp;
[Firefox](https://addons.mozilla.org/firefox/addon/nottee/) &nbsp;·&nbsp;
[Website](https://nottee.nikz.in/) &nbsp;·&nbsp;
[Guide](https://nottee.nikz.in/guide/) &nbsp;·&nbsp;
[Changelog](CHANGELOG.md)

<br>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/img/readme/reader-dark.png">
  <img src="docs/assets/img/readme/reader-light.png" alt="A meeting in nottee: the waveform with your microphone on top and the others below in one colour per speaker, the play and trim buttons, and the transcript with a name on every line." width="900">
</picture>

<sub>The pictures on this page show simulated meetings with made-up names.</sub>

</div>

## Why nottee

<table>
<tr>
<td width="33%" valign="top"><b>Stays on your PC</b><br>Recordings, transcripts and voiceprints are plain files in a folder you choose. They leave it only if you switch on Google Drive or a copy folder.</td>
<td width="33%" valign="top"><b>Knows who spoke</b><br>Name a speaker once. nottee proposes that person by voice in later meetings, and you confirm or reject with one click.</td>
<td width="33%" valign="top"><b>English, whatever was spoken</b><br>Meetings that mix languages come out in English by default. "As spoken" is one setting away.</td>
</tr>
<tr>
<td width="33%" valign="top"><b>Works with loudspeakers</b><br>The others' voices are taken out of your microphone's track, so nobody's words should appear twice.</td>
<td width="33%" valign="top"><b>Every word can be put right</b><br>Click a line to hear it. Correct it, or drag words to whoever really said them.</td>
<td width="33%" valign="top"><b>Ready for Claude</b><br>A small MCP server lets Claude search your meetings and draft minutes. Only you can approve them.</td>
</tr>
</table>

## A closer look

**While you talk**, the window shrinks to a strip with the sound of both sides.
**Mark** highlights what is being said.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/img/readme/strip-dark.png">
  <img src="docs/assets/img/readme/strip-light.png" alt="The strip shown during a recording: the title, the time, the sound of both sides with a marked moment, and the buttons Mark and Stop." width="580">
</picture>

<table>
<tr>
<td width="50%"><img src="docs/assets/img/readme/menu.png" alt="A selection on the waveform with its menu: play it, loop it, copy its text, mark its lines, export it as audio, make it a meeting of its own, cut it away."></td>
<td width="50%"><img src="docs/assets/img/readme/split.png" alt="The panel that splits one recording into two meetings, each part with its own title and first words."></td>
</tr>
<tr>
<td><b>Select, then right-click.</b> Play, loop, copy, export or cut any part. Cuts never change the recording.</td>
<td><b>Two calls in one recording?</b> Split it without losing sound quality, and put it back together if you change your mind.</td>
</tr>
</table>

**Put words under the right name.** Edit transcript shows every word under its
sound, with one track for each speaker. Drag it to whoever said it.

<img src="docs/assets/img/edit.png" alt="Edit transcript: the waveform zoomed in, and under it one track for each speaker with the words in it. Three words are being given to a new speaker." width="820">

## How it works

```mermaid
flowchart LR
  subgraph B["Your browser"]
    M["Google Meet tab"] --> E["nottee extension<br/>start, end, live captions"]
  end
  subgraph P["Your PC"]
    H["nottee hub<br/>127.0.0.1 only"]
    R["Recording engine<br/>Whisper, voices, echo removal"]
    W["nottee window"]
    F[("Your folder<br/>Markdown, audio")]
    H <--> R
    H <--> W
    H --> F
  end
  E --> H
  H -.->|only if you connect it| G["Google Drive"]
  F -.->|only if you add it| C["Claude or another AI app, through MCP"]
```

The extension tells nottee when a meeting starts and ends and hands over the
live captions Meet shows. The captions are the live view during the call and are
kept next to the transcript; the transcript itself is made from the recording.
If the recording engine is not installed or fails, a meeting still keeps its
captions and says why it was not recorded.

> [!IMPORTANT]
> Tell the people in the call that you record it. In some places the law asks for
> their consent.

> [!NOTE]
> nottee was tested mostly on simulated meetings. What was tried on real ones, and
> what was not, is listed under
> [What has been tested, and what has not](#what-has-been-tested-and-what-has-not).

## Install

You need Windows 10 or 11. An NVIDIA graphics card is recommended: without one
Whisper runs on the processor and is much slower.

1. **Install nottee.** Download `nottee-setup-<version>.exe` from the
   [latest release](https://github.com/nikhiljohn10/nottee/releases/latest) and run it. Its page "Programs nottee
   needs" shows what is missing on the PC and installs what you tick. The installer is not
   signed, so Windows shows a blue warning: choose **More info**, then **Run
   anyway**. [How to check the file first](https://nottee.nikz.in/guide/index.html#warning).
   Or install it from the [Microsoft Store](https://apps.microsoft.com/detail/9MX8C4Q7RPVR), without that
   warning: see [the two editions](#the-microsoft-store-edition).
2. **Add the extension** from your browser's own store:
   [Chrome and Brave](https://chromewebstore.google.com/detail/blobjoldhbdfnabdhljghmmimnhnkglk),
   [Edge](https://microsoftedge.microsoft.com/addons/detail/obooobmhjaajmhdkjkeagghkmfmphbdp) or
   [Firefox](https://addons.mozilla.org/firefox/addon/nottee/).
3. **Connect the browser**, once. nottee asks "Connect Chrome to nottee?": press
   **Connect**. Until then nothing from that browser is recorded.
4. **Set up recording**, once. Press **Install engine** on the first page or in
   Settings. It downloads about 3 GB (see [Recording](#recording)).
5. **Join a Google Meet.** nottee switches captions on, shows a short "nottee is
   capturing" note in the tab, and starts recording. When you leave, the
   recording is transcribed and saved.

More about the installer, updates and removing nottee is under
[The installer](#the-installer).

<details>
<summary><b>On this page</b></summary>

- [Install](#install), [from the source](#run-it-from-the-source), [the browser extension](#the-browser-extension)
- [Where the transcripts go](#where-the-transcripts-go) and [Claude and other AI apps](#claude-and-other-ai-apps)
- [The window](#the-web-gui)
- [Backup and restore](#backup-and-restore)
- [The Windows app](#the-windows-app) and [its installer](#the-installer)
- [Recording](#recording): [set-up](#set-it-up-once), [use](#use-it), [audio and voiceprints](#your-audio-and-voiceprints), [what has been tested](#what-has-been-tested-and-what-has-not)
- [What to know before relying on it](#what-to-know-before-relying-on-it) and [Troubleshooting](#troubleshooting)
- [Development](#development) and [Licence](#licence)

</details>

### The Microsoft Store edition

The same nottee in a package that Microsoft signs, so Windows shows no warning. It
brings its own Node.js and Python, and the Store updates it. Two things differ: a
browser is connected with a code instead of one click (Settings, Connections), and
a new version arrives there some days later than here.

### Run it from the source

You need [Node.js](https://nodejs.org) 20 or newer. There is nothing to `npm install`.

```
git clone https://github.com/nikhiljohn10/nottee.git
cd nottee
npm start
```

`start-nottee.cmd` does the same with a double-click. The window opens in your
browser at <http://127.0.0.1:4317>; keep the terminal open during meetings.
Without the installer a browser is connected with a code: in Settings, under
Connections, open **Use a pairing code instead**, press **Show a code**, click the
nottee button in the browser's toolbar and paste it under "Pairing code".

### The browser extension

| Browser | How |
| --- | --- |
| **Chrome, Brave** | **Add to Chrome** in the [Chrome Web Store](https://chromewebstore.google.com/detail/blobjoldhbdfnabdhljghmmimnhnkglk). |
| **Edge** | **Get** in [Microsoft Edge Add-ons](https://microsoftedge.microsoft.com/addons/detail/obooobmhjaajmhdkjkeagghkmfmphbdp). |
| **Firefox** | [Mozilla's site](https://addons.mozilla.org/firefox/addon/nottee/): **Add to Firefox**. |

<details>
<summary><b>Load it by hand</b> (for development)</summary>

**Chrome, Edge and Brave**

1. Open `chrome://extensions` (Edge: `edge://extensions`, Brave: `brave://extensions`).
2. Switch on **Developer mode**.
3. **Load unpacked** and pick the folder `extension/chromium`. In nottee,
   Settings, Connections has a button that opens it.
4. Pin nottee to the toolbar.

**Firefox**

1. Open `about:debugging#/runtime/this-firefox`.
2. **Load Temporary Add-on** and pick `extension/firefox/manifest.json`.
3. Click the nottee toolbar button once; if it shows "Allow nottee to read Meet
   captions", click it.

Firefox removes temporary add-ons when it restarts. To install it for good
without Mozilla's page, either

- sign it yourself (free, stays private): zip the contents of
  `extension/firefox`, upload it at <https://addons.mozilla.org/developers/> as
  an add-on distributed "On your own", and install the signed `.xpi` you get
  back; or
- use Firefox Developer Edition, Nightly or ESR, set
  `xpinstall.signatures.required` to `false` in `about:config`, and install the
  zip from `about:addons`.

</details>

## Where the transcripts go

| Destination | How |
| --- | --- |
| **This computer** | Always. `data/transcripts/<date> <time> <title>.md`, plus the raw record in `data/meetings/*.json`. Change the folder in Settings. |
| **Google Drive, the easy way** | In Settings, under Files and backup, set "Also copy finished transcripts to" to a folder inside Google Drive for desktop (for example `G:\My Drive\nottee`). Drive syncs it like any other file. Works the same with OneDrive or Dropbox. |
| **Google Drive, via the API** | In Settings, under Connections, press **Set up Google Drive**: paste the client ID and secret of your own Google Cloud OAuth client (type "Desktop app", Drive API enabled), then Connect. nottee uploads each finished meeting as a Markdown file or a Google Doc. It asks only for the `drive.file` scope, so it can see nothing in your Drive except the files it created. |
| **Claude, other AI apps** | Connect them in Settings, Connections, AI apps (below), or let Claude read the Drive folder through its Google Drive connector. |

### Claude and other AI apps

nottee ships a small MCP server with five tools: `list_meetings`,
`search_transcripts`, `get_transcript`, `list_highlights` and
`save_minutes_draft`. `get_transcript` gives the final text of a meeting;
with `version` it gives the `transcribed` text or the `captions` instead, or
says why the meeting does not have it.

In nottee open Settings, Connections, **AI apps**, and press the button of the
app. Claude, VS Code, Cursor and LM Studio then open and ask whether to add
nottee. Claude Code and Codex are set up by their own command after you said yes
in nottee; start them again afterwards. For any other app, **Another app** shows
the block to copy, with your real paths filled in:

```json
{
  "mcpServers": {
    "nottee": { "command": "C:\\path\\to\\node.exe", "args": ["C:\\path\\to\\nottee\\mcp\\server.js"] }
  }
}
```

What an app reads is sent to the company whose AI it uses.

Then ask things like "what did we decide about the budget in
yesterday's meeting?". The MCP server reads the files directly, so the hub does
not have to be running. Only handing in a draft of minutes needs it.

## The web GUI

- Every meeting, newest first, with a live marker on the one in progress.
- Search across everything that was said.
- A "who spoke when" strip per meeting; click a segment to jump to that moment.
- Click the title to rename a meeting. Click a speaker in the legend to rename
  them (useful for "You" and for people Meet labels oddly).
- Copy, download as Markdown / text / SRT / JSON, send to Drive, delete
  (deleted meetings move to `data/trash/`, nothing is erased).
- Several meetings at once: Ctrl+click or Shift+click in the list, or
  **Select several**. Then download their texts as one ZIP file or delete them.
- Find in a meeting: Ctrl+F marks the words in the text, counts them on each
  of the three tabs and shows on the waveform where they are.
- **Split…** under the waveform makes several meetings of one recording, for
  two meetings that ended up in it. Right-click a place or a selection for the
  same. nottee offers the places where the call was left and joined again and
  the long silences. Every part keeps its sound without loss, its text, names,
  checks and highlights. The whole recording moves to the trash folder and can
  be put back together from any of its parts.
- **Import a file** above the list makes a meeting of a sound or video file
  that nottee did not record, up to 8 GB. The file is only read. Its sound is
  kept as one track, so your own voice is one of the speakers there.
- Light or dark: the button with the sun, moon or half disc next to the search field changes between
  the theme of Windows, light and dark. Settings, Appearance also has the
  size of the text and a switch for less motion.
- The right mouse button opens nottee's own menus, never the browser's. Each
  place has its own: the waveform (an empty place, the selection, a cut, a
  speaker's lane), a line, a speaker, the minutes, a meeting in the list, a
  person, a line in Actions, a text field, marked text. An item that cannot be
  used is grey and says why. The Menu key and Shift+F10 open the same menus.
- While a recording runs, the app's window becomes a small strip that stays in
  front: the sound of both tracks, the time, every warning, Mark, Stop. Drag it
  where you want it. Settings, Appearance switches this off. A window that was
  in the tray stays there.
- "Mark this moment" (in the strip, the recording box and the tray menu, or
  with a key you choose in Settings, Appearance) makes a highlight of the line
  being said, as soon as there is a transcript.
- Settings, Appearance has a second set of colours for the speakers and the
  marked lines, for colour-blind readers.

## Backup and restore

Settings, Files and backup, has a section "Backup and restore". Enter a folder, best on another
drive, and save it. Nothing is backed up or restored by itself: it happens
only when you press a button there.

- **Check and back up** copies your settings and the whole data folder into
  `nottee-backup` inside that folder: meetings, transcripts, recordings, and
  the people nottee knows with their voiceprints. Later backups copy only
  what changed. A file that is no longer in the data folder is moved to the
  backup's `removed` folder, never erased.
- **Check and restore** copies the backup back and takes over its settings.
  Meetings that are only on this computer stay. A file the backup replaces,
  and the settings as they were, are moved to a `restore-...` folder in the
  trash folder inside the data folder first.
- **Three checks run before either.** The page shows them and starts nothing
  while one of them stops it:
  1. *Settings and version:* the format of the settings and of the backup,
     and which nottee version made the backup.
  2. *Dependencies:* Node.js, and for a restore whether the recording engine
     and its models are on this computer (without them recordings can be
     restored, read and played, but not transcribed again).
  3. *Requirements:* the folder can be written to and is outside the data
     folder, there is enough free space, file names are not too long, and no
     meeting is being recorded or transcribed.
- **What is in a backup:** plain copies with the same names and layout as the
  data folder, a list of every file with its checksum (`backup.json`), and a
  `README.txt` that explains it. The files can be read, or copied back by
  hand, without nottee.
- **Keep it private.** The backup holds your voiceprints and, if you
  connected it, the access to your Google Drive.
- **Not in a backup:** the models (they can be downloaded again) and the
  trash folder.
- **Between versions:** a backup from an older nottee restores into a newer
  one; its settings are brought to the current format. A backup from a newer
  nottee restores into an older one as long as the newer version says the
  older can read it; settings the older version does not know are kept. Only
  a backup in a format this version cannot read is refused, with the advice
  to update nottee first.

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
  while transcribing, amber when something needs a look (a missing sound
  source, the recording engine not running), grey while nottee starts, sets
  up the recording engine, or is not running. No dot means ready. The tooltip says the
  same in words, and a notification appears when a recording starts or stops.
- **Right-click the tray icon** for: Open nottee, Mark this moment and Stop the
  recording (while one runs), Start at login, Open the log folder, Quit.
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

### The installer

`app\installer\out\nottee-setup-2.2.0.exe` installs nottee like any other
Windows program: the app, the hub, both browser extensions and the engine's
source. It brings no Node.js of its own: it uses the one on the PC and
installs or updates it when you tick that (see the next point). Build it
with (needs
[Inno Setup 6](https://jrsoftware.org/isinfo.php) besides the .NET 10 SDK):

```
app\build-installer.cmd
```

- **The page "Programs nottee needs"** shows what is on the PC and which
  version: Node.js, Python 3.11, the WebView2 runtime, the Visual C++
  libraries and the NVIDIA driver. For each it gives the lowest version
  that works and the recommended one. What you tick is downloaded from its
  maker's own site, checked against the maker's checksum where one exists,
  and installed, with a progress bar; untick what you do not want. Only
  Node.js is needed for nottee to run at all, so a missing Node.js stays
  ticked. A Node.js that is there is updated within its own line (22 stays
  22); one that came from another tool such as nvm is used as it is.
  Installing Node.js or the Visual C++ libraries makes Windows ask for
  administrator rights. A silent install installs none of them unless
  `/DEPS=required` or `/DEPS=all` is given, and stops when Node.js is
  missing.
- **Everything nottee downloads is listed in one public file,**
  [`dependencies.json`](dependencies.json): each program and model, its
  lowest and recommended version, the address, the size, the checksum, and
  the package mirror. The installer's page is made from that file.
- **Its first box asks who to install for.** "Install for me only" is the
  default: it asks for no administrator rights and proposes
  `%LOCALAPPDATA%\Programs\nottee`. "Install for all users" makes Windows ask
  for administrator rights and proposes `C:\Program Files\nottee`. You can
  choose another program folder either way, for example on a drive with more
  room. Recording later adds about 3 GB of Python packages (to that folder, or to
  your own profile in an install for all users).
- **An install for all users** still has one meetings folder, shared by every
  Windows user who starts nottee, and "Start at login" stays a choice of
  each user. Nothing in the program folder is writable. The recording
  setup, which runs without administrator rights, builds its Python
  environment in each user's own profile
  (`%LOCALAPPDATA%\nottee\engine`, about 3 GB per user).
- **nottee updates itself with one click.** It asks GitHub for the newest
  version when it starts, when you open its window and once a day, downloads
  a newer installer, and checks it against the SHA-256 GitHub publishes. Then
  the side bar and Settings, under Engine and updates, show **Update now**. Nothing is installed without
  that click, and not during a recording or a transcription. If the new
  version needs newer packages or models for the recording engine, nottee
  downloads only those afterwards. In an install for all users Windows asks
  for administrator permission each time. Settings has "Only tell me" and
  "Do not check".
- **An update does not ask again.** It installs the way, and into the folder,
  of the copy it finds. For a silent install, `/CURRENTUSER` or `/ALLUSERS`
  chooses; without either it is for the current user.
- **It asks where your meetings are kept.** Transcripts, recordings,
  voiceprints, models and `nottee.config.json` go into that folder, never into
  the program folder. To keep using meetings you already have, choose the
  folder that holds your `data` folder and `nottee.config.json`.
- **Updating** is running a newer installer. It keeps the meetings folder and
  the engine's Python environment. Quit nottee first; the installer refuses
  to run while nottee is running.
- **Removing** it (Windows Settings, Apps) deletes the program folder, the
  engine's Python environment and its start-at-login entry. Your meetings
  folder is left exactly as it is.
- **Recording** needs Python 3.11 (the page above can install it) and the
  one-time setup: press
  **Install engine** in Settings, or start "Set up
  recording" from the Start menu.
- **The browser extension** comes from the browser's store (see
  [The browser extension](#the-browser-extension)). A copy to load by hand is in
  the program folder (`extension\chromium`); Settings has a button that opens it.
- **The installer is not signed.** On the PC that built it Windows shows no
  warning. A copy downloaded from the internet on another PC gets the blue
  "Windows protected your PC" box (choose More info, then Run anyway); only a
  bought code-signing certificate removes that.

If the hub is not running during a meeting you lose nothing: the extension
keeps the meeting in the browser and hands it over the next time the hub is up.
The extension popup can also download any recent transcript directly.

## Recording

nottee records the call on this computer, transcribes it with Whisper, and
learns to recognise the people in it by voice. The transcript does not depend
on Meet's captions; a meeting keeps its captions and its recording side by
side.

What it does:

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
- **Follows your devices.** If you plug in a headset during a call and
  Windows makes it the default, nottee moves the recording of the computer's
  sound to it and notes that on the meeting. A microphone that disappears is
  shown as a warning; when another one appears, nottee picks it up. A device
  you chose by name in Settings is kept.
- **Splits the others into speakers** ("Speaker 1", "Speaker 2") and shows
  them on a two-lane waveform: you on top, the others below, coloured by
  speaker. Click anywhere to listen. If the number of speakers is wrong, say how
  many people spoke, and nottee sorts the voices again without transcribing.
- **Learns voices.** Click a speaker, give a name once, and that person is
  recognised in later meetings. You confirm or reject what nottee proposes
  with one click, and each answer makes the next result better. The names
  Meet's captions showed are offered as hints.

### Set it up (once)

You need Windows 10 or 11, an NVIDIA graphics card with a current driver, and
[Python 3.11 (64-bit)](https://www.python.org/downloads/release/python-3119/).
Without a usable NVIDIA card it still works, but Whisper then runs on the
processor, is much slower, and needs about 5 GB of free memory while it runs.

1. Start nottee and press **Install engine** on its first page (later: in
   Settings, under Engine and updates).
   nottee tells you what will be downloaded and asks. It then creates a Python
   environment in `engine\.venv`, downloads the pinned packages (about 1.5 GB,
   about 3 GB on disk) and, if they are missing, the models (1.53 GB for
   Whisper medium, 33 MB for the speaker models) into `data\models`. A
   progress bar shows the megabytes downloaded and the time left; what the
   setup printed is in `engine-setup.log` in the log folder. You can pause
   it and continue later: the download carries on where it was, also after
   nottee was closed or the connection dropped. If the official package
   server is slow on your network, open "Is the download slow?" and tick the
   mirror before you start or continue; every file is still checked against
   the checksum the official site publishes. Until the setup has finished the
   engine counts as not installed. It stops with a message if Python 3.11 is
   missing. Without an NVIDIA driver it leaves NVIDIA's packages out and
   downloads about 150 MB instead of 1.5 GB. If you add a card later, press
   **Repair engine**.
   Nothing is installed outside the nottee folder, your data folder and, in
   an install for all users, your own profile, and nothing is recorded while
   the setup runs.

   The same setup can be run by hand: double-click `engine\setup.cmd`. Run
   that way it waits for a key before the packages and asks before the models.
2. The recording engine starts by itself when the setup has finished, and
   Settings says that it is up to date. The same button, then named **Repair
   engine**, runs the setup again and keeps what is already there.
3. In Settings, under Recording, pick your microphone and output device (or
   leave the Windows defaults), press **Show live levels** and talk, and make a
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
  tries once more by itself. The recording is kept in every case.
- **Meet's captions next to the transcript:** when the meeting also had
  captions, each transcript line shows the caption Meet displayed at that
  moment; **With captions** switches that off. Captions are placed about a
  second late, because Meet shows them after the words.
- **Three texts of one meeting:** the panel at the right has a tab for each.
  **Final** is the transcript with your corrections, names and trim; search,
  the downloads, Drive and Claude use it. **Transcribed** is what Whisper
  wrote, without anything you changed. **Captions** is what Google Meet
  showed. A meeting may lack any of them, and the tab then says why.
- **Give each part the room you want:** drag the line under the waveform or
  the line next to the text, or move it with the arrow keys; a double click
  sets it back. **Hide** folds the text away. nottee keeps the sizes. In a
  narrow window the text goes under the waveform.
- **Analysis and details:** under the waveform you see how much each person
  spoke, who spoke when, what is highlighted, how many lines are checked, how
  long two people talked at once and how long nobody spoke. nottee counts
  this on your PC from the meeting itself.
- **Check a line by ear:** listen to a line and say which text is closer to
  what was said: **Whisper closer**, **Meet closer**, or **edit** to type it
  yourself. The count of each is shown above the transcript. Your text is
  what the transcript, search and exports then show; Whisper's and Meet's
  versions are kept with it. These checked lines are the material for
  training the model on your voices later (planned as v3, not built).
- **Names spelled your way:** Settings has a list of names, and the names in
  People and in Meet's captions are added on their own. When Whisper writes a
  name almost like one of them ("Arjoun" for "Arjun"), nottee corrects it and
  the details of the meeting say which names it changed. Whisper itself is not given the
  list: on a real meeting that made it leave out more than half of the talk.
- **Edit transcript:** when a line holds words of several people, the button
  under the waveform opens the recording zoomed in, with every word under its
  sound and one track for each speaker. Drag across words, then up or down to
  whoever said them, or press the speaker's number. A click on a name plays
  that speaker alone. One **Save** stores it all, and Undo takes it back. The
  words of your own microphone can be given to somebody who sat next to you, and
  words on the others' track can be made yours.
- **Missing words:** where somebody speaks and Whisper wrote nothing, nottee
  listens twice more and adds the words only when both times say nearly the
  same (marked "second pass"). On by default with an NVIDIA card. In Edit
  transcript, G goes to the next part without words, where you take a
  suggestion, press **Listen again**, or type what is said.
- **Silence and Mute:** in Edit transcript, **Silence** makes words belong to
  nobody, for example those of a television: they leave the transcript, search,
  exports, Drive and Claude, and can be given back. **Mute…** under the waveform
  makes a selected part silent when you play or export it. Neither erases
  anything: the recording and your backups still hold it.
- **Remove echo:** makes a second copy of the sound for listening, without the
  echo of your loudspeakers and with less of the others' rooms. It runs only
  when you press it, and the recording stays as it is.
- **Another model:** Settings, Engine and updates, **Choose models** offers
  Whisper large-v2 and large-v3 (3.1 GB each) besides medium. Every model keeps
  its own text of a meeting, and **Text by** changes between them. Names you
  confirmed go along.
- **Trim the meeting:** the waveform works like the one in an audio editor.
  Drag over a part to select it, then **Cut selection** (or Delete) takes it
  out, and **Keep only selection** takes out everything before and after it.
  **Cut silences** marks every stretch where both tracks stay quiet. A cut
  shows hatched in red; drag its edge to adjust it, or click it and press
  **Restore** to bring it back. Undo and Redo work on all of this (and on
  names and corrected lines), and nothing of the trim is stored until you press **Save trim**. Trimming never changes
  the recording: a cut is only a pair of times kept with the meeting.
  Playback skips the cuts, and the lines inside them leave the transcript,
  search, the downloads, Drive and Claude. In the reader they stay visible,
  struck through, until you hide them.

- **Trim from the transcript:** the ▭ next to a line selects that line on the
  waveform. Shift-click selects every line up to there, Ctrl-click adds or
  removes a line, and Delete trims what is selected. A trimmed line has a
  **bring back** link.
- **Snapping and nudging:** an edge you drag lands on the start or end of a
  line, on the edge of a cut or on the playhead when one is near. S switches
  that off and on, and holding Alt drags freely. The comma and full stop
  keys move the edge you touched last by 0.1 second, with Shift by 1 second.
- **Speed and silence:** a meeting plays at 0.5× to 2× (J slower, L faster,
  K pause). **Skip silence** passes over every stretch where nobody speaks
  for 2 seconds or longer while playing; it trims nothing.
- **Speaker lanes:** under the two tracks, one thin lane per person shows
  when they speak. Each person has a chip with their talking time. The name
  plays that person alone, **skip** passes over what they say, and
  **select** selects everything they said, to trim it or to keep only it.
  nottee cannot separate voices that overlap: people who talk at the same
  time are heard, and selected, together.
- **Two voices at once:** when two of the other people talk at the same
  time, the line is marked "two voices" and the waveform shows a dark bar
  under the others' track. Such a line may mix the two or miss one of them,
  so it is worth checking by ear. nottee marks these lines; it does not
  separate the voices. A meeting transcribed with an earlier version gets
  its marks the first time it is opened, if its audio is still there.
- **Highlights:** the ☆ next to a line, or H while listening, marks the line
  as a highlight, a decision, an action item or a question, with a note. The
  highlights are listed under the waveform, flagged on the waveform, and
  written at the top of the Markdown copy, so Drive and Claude get them too.
  They are kept when the meeting is transcribed again.
- **Actions:** the page "Actions" lists the marked lines of all recorded
  meetings, by kind. Action items and questions have a tick for done.
- **Minutes:** every meeting has a "Minutes" part. Write them there, or press
  **Copy a request for Claude** and paste it into Claude, which reads the
  transcript and hands a draft to nottee. Check it, edit it, and **Approve**
  it. Until then the draft is only seen in nottee; approved minutes are
  written at the top of the Markdown copy.
- **Export audio:** the list in the trim toolbar saves the meeting without
  its cuts, or only the selection, as a new MP3 or FLAC file. It holds what
  you chose to hear: both tracks, only yours or only the others. The
  recording is not changed.
- **Check line by line:** the button above the transcript plays the next
  line that is not checked yet, in a loop. W, M or E judges it and the next
  line starts; X leaves a line for later and Esc stops.
- **Hear one line again and again:** the round ▶ button next to every line
  plays only that line, in a loop, until you press it again, press Space, or
  move the playhead somewhere else. The time above it plays on from there.
- **The waveform stays in view:** the text scrolls in its own panel. In a
  narrow window the play controls stay at the top of the page.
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
Ctrl+Y undo and redo, Ctrl+S saves the trim, Ctrl+F finds words, comma and full stop move the
edge touched last, S switches snapping. J, K and L change the speed and
pause, Shift+Space plays the selection in a loop, Ctrl+C copies its lines,
Shift+Home and Shift+End select up to the start or the end, H highlights the line being played. The same list is in the reader
under "Keyboard and mouse".

### Your audio and voiceprints

- Recordings are in `data\audio`, one folder per meeting. Until you press
  **Finished labelling** they are kept lossless and nothing is removed.
- After that, Settings decides: **Keep all compressed** (default, about 15 MB
  per hour), keep all lossless (about 115 MB per hour), or delete after 30 or
  7 days. The transcript always stays.
- A voiceprint is biometric data. It is stored in `data\people` on this
  computer, is never part of the Google Drive upload or anything else that
  leaves the machine, and **People → Delete person and voice data** removes
  it, also the voice samples in the meetings where you named that person. The
  samples of speakers without a name stay next to a meeting's recording until
  you delete the meeting and empty `data\trash`.
- Only the Markdown transcript is ever uploaded to Drive, as before.
- Recording other people needs their knowledge, and in many places their
  consent. Say that you are recording.

### What has been tested, and what has not

Tested on this project's target PC (Windows 10, GTX 1080 Ti), and where it says so on a
second one (Windows 11, RTX 3070):

- Whisper medium runs on the graphics card with CUDA 12 and cuDNN 9.10.2.
- Recording through the real Windows loopback device, and the whole chain
  from recording to a labelled transcript, on **simulated meetings** made
  from Windows' built-in voices: every sentence transcribed on the right
  track, loudspeaker echo removed, two voices told apart and recognised in a
  second meeting. `npm run test:v2-real` repeats this.

- One real meeting of 88 minutes with loudspeakers was measured afterwards
  on a copy of its recording. It showed that echo removal had done nothing
  there, and why; with the fix the echo goes down by about 22 dB on that
  copy. The numbers are in `docs/REVIEW-2026-12-24.md`.
- On copies of that meeting and of a second real one (39 minutes): how often
  words of the others stand in your lines. 15 of 1,776 words and none of 447,
  counted by a program and not by ear.
- On the second PC: four podcasts, two of them in Malayalam, recorded from the
  computer's sound and transcribed. In two of them nottee found 3 of 3 and 5 of
  6 speakers. In the other two, about 2 minutes each were corrected by hand: 90%
  and 92% of the words there were with the right person.
- Following a changed output device and finding a microphone again: with
  simulated devices, and on the real loopback device with a pretended change.

Not tested yet, so treat as unknown until you have tried it:

- A real Google Meet call recorded from start to end with this version.
- Your real microphone with the changed recorder. Tests are not allowed to
  open the microphone, so the fix for the shifting tracks was tried with
  simulated devices only.
- A headset really plugged in, or a microphone really unplugged, during a
  call.
- What is new in 2.1.0, on a real call: it was tried on recordings and on
  simulated meetings. Silence and Mute on simulated meetings only.
- The right-click menus, find, import and splitting on a real meeting, and the
  strip on a real call.
- Connecting Claude, VS Code, Cursor and LM Studio with the new buttons, up to
  the answer to a question about a meeting.
- Malayalam in real meetings, and how good its English translation is.
- Recognition of real people across real meetings, and long meetings (clock
  drift between the two tracks over hours).
- Several people sharing one remote microphone, and people talking over each
  other: expect mistakes there, and correct them by hand.

Everything the computer plays is recorded, including notification sounds and
music. Recording only the browser's sound is not built.

To remove the recording engine: quit nottee, then delete `engine\.venv` and
`data\models`. nottee then keeps only Meet's captions for new meetings and
marks each one as not recorded. `data\audio` holds your recordings and
`data\people` the voiceprints.

## What to know before relying on it

- **Captions are the live view.** nottee switches Meet's captions on for you;
  if you switch them off, the live view pauses, and the recording carries on. Set the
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
- **Connect each browser once.** nottee takes meetings only from a browser
  extension you connected, and the extension hands meetings only to
  your nottee. nottee asks once after you added the extension; if the
  question does not come, click the nottee button in the browser's toolbar
  and press **Connect**. Until a browser is connected, its meetings stay in the
  browser and are not recorded; nottee, the extension's popup and a note in
  the Meet tab all say so.
- **Only a page nottee opened sees your meetings.** The hub keeps a key in
  your Windows profile and answers only to who holds it: the nottee window,
  and a browser that nottee opened itself (`npm start` and
  `start-nottee.cmd` do that with an address that works once; the browser
  remembers it). A page opened any other way says "Open this page through
  nottee". This keeps other Windows accounts and other programs on the PC
  out of your meetings. An install "for all users" is different by design:
  its users share one meetings folder. `docs/SECURITY-2026-12-24.md` has
  the audit and what is open.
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
| Speaker shows as "You" | Set your name in Settings, under Recording, or click the speaker in the legend to rename. |
| Nothing happens in Firefox | Open the popup and grant access; reload the Meet tab. |
| Port 4317 is taken | Set `"port"` in `nottee.config.json` and the same address in the extension popup. |

## Development

```
npm run build:ext    # copy extension/src into extension/chromium and extension/firefox
npm test             # hub, Drive flow (against a local stand-in), MCP server; and, when
                     # engine\.venv exists, v2 with fake audio devices and stand-in models
npm run test:v2-real # v2 end to end with the real Whisper and speaker models (needs the GPU setup)
npm run test:e2e     # real Chromium + extension + hub against a simulated Meet page, the menus, splitting
                     # (needs: npm i -D playwright && npx playwright install chromium)
npm run lint         # ESLint over the JavaScript (fetched by npx; settings in eslint.config.js)
ruff check .         # Ruff over the Python; `ruff format .` formats it (settings in ruff.toml)
```

How to contribute, the code style and which check to run after which change
are in [CONTRIBUTING.md](CONTRIBUTING.md). Changes per version are in
[CHANGELOG.md](CHANGELOG.md). To report a weakness, see [SECURITY.md](SECURITY.md).

```
server/      hub: index.js (HTTP + API), store.js (files), format.js, drive.js, public/ (web GUI)
             v2.js and v2view.js are the recording side; public/v2.js is its GUI
extension/   src/ (shared code), manifest.*.json, chromium/ and firefox/ (built, ready to load)
mcp/         MCP server for Claude
scripts/     build and pack the extension, make the installer's list of programs
test/        hub tests and the end-to-end harness
engine/      v2 (Python): nottee_engine/ (recorder, Whisper, echo removal, speakers, voiceprints),
             setup.cmd, preflight.cmd, preflight.py, pinned requirements
             fetch_wheels.py (downloads the packages so a download can be continued)
app/         the Windows app and its installer
dependencies.json   everything nottee downloads: versions, addresses, checksums, the mirror
docs/        index.html, guide/, assets/: the website (GitHub Pages serves this folder)
             RESEARCH.md: how Carly does it, the options, and why nottee is built this way
             PLAN-v2.md: the plan for local recording, Whisper and speaker recognition,
             and what was built and verified, version by version
             PLAN-2.0.md: the same for release 2.0 (versions 1.10 to 1.15, published as 2.0.0)
             REVIEW-2026-12-24.md: the code review, its fixes and the measurements
             PUBLISHING.md: how to put the extension in the browser stores
             TEST-AUDIO.md: free recordings on the web for testing
             SECURITY-2026-12-24.md: the security audit and the checks since, what was fixed, what is open
```

Edit files in `extension/src`, run `npm run build:ext`, then reload the
extension in the browser.

### The website

`docs/index.html` is the landing page and `docs/guide/` the guide for
people who use nottee. They are plain HTML with one stylesheet
(`docs/assets/site.css`), no build step and no script, and they load
nothing from another site: the three fonts are in `docs/assets/fonts`.
GitHub Pages serves the folder as it is (repository Settings, Pages,
"Deploy from a branch", branch `main`, folder `/docs`). `docs/CNAME` names
its address, <https://nottee.nikz.in/>. The Markdown files
in `docs/` are the project's own notes and are not part of the site.

To look at it locally, serve the folder with any static file server, for
example `npx http-server docs`. `npm test` checks every link, anchor and
picture (`test/site.test.js`). The screenshots show a simulated meeting,
never a real one.

## Licence

[MIT](LICENSE). The programs, packages and models nottee downloads have
their own licences; [dependencies.json](dependencies.json) names each of
them and where it comes from.
