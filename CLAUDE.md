# nottee

Automatic Google Meet transcripts kept on the owner's own Windows PC.
The caption side (v1): a browser extension reads Meet's live captions and
pushes them to a local Node hub with a web GUI, optional Google Drive upload,
and an MCP server for Claude.
The recording side (v2, tested on simulated meetings only): a Python engine
records microphone and system audio as two tracks, transcribes with Whisper
medium on the GPU, removes loudspeaker echo, splits speakers and recognises
them with voiceprints.
Since version 1.1.0 (24 December 2026) there is no captions-only mode and no
switch: nottee always records, and the captions are the live view and the
lines shown next to the transcript. The owner asked for that removal.
The roadmap of release 2.0 (the window, menus, themes, the meeting page) is
`docs/PLAN-2.0.md`; read it before work on any of those. "2.0" is a release,
"v2" is the recording side.
The plan is in `docs/PLAN-v2.md`; its "As built" section says what exists,
how it was verified and where it differs from the plan. Read it before any
v2 work.
Background on why it is built this way: `docs/RESEARCH.md`.

## Commands

```
npm start            # hub on http://127.0.0.1:4317 and open the GUI
npm run hub          # hub without opening a browser
npm test             # hub, Drive flow (local stand-in for Google), MCP server,
                     # and v2 (test/v2.test.js, test/engine.test.js) when engine/.venv exists
npm run test:v2-real # v2 end to end with the real models and the GPU (about 1 minute)
npm run build:ext    # copy extension/src into extension/chromium and extension/firefox
npm run pack:ext     # build:ext, then the two store upload files in extension/dist (see docs/PUBLISHING.md)
npm run test:e2e     # real Chromium + extension + hub against test/e2e/mock-meet.html
npm run mcp          # MCP server on stdio
npm run lint         # ESLint over the JavaScript (npx fetches ESLint; settings in eslint.config.js)
ruff check .         # Ruff over the Python (settings in ruff.toml); `ruff format .` formats it
app\build.cmd        # the Windows app: app\dist\nottee.exe (needs the .NET 10 SDK)
app\build-installer.cmd       # the installer: app\installer\out\nottee-setup-<version>.exe
                              # (needs Inno Setup 6; add "test" for a copy named "nottee test")

engine\setup.cmd                  # v2: Python 3.11 venv in engine/.venv, pinned packages, models
engine\preflight.cmd              # v2: the pre-flight; writes engine/preflight-report.md
engine\.venv\Scripts\python.exe -m unittest test.v2.engine_test   # engine unit tests alone
```

- There is nothing to `npm install`. The hub has no dependencies (Node 20+).
- `npm run test:e2e` needs `npm i -D playwright` and a Chromium or Chrome for
  Testing binary; set `CHROME_PATH` to it. Regular Google Chrome refuses
  `--load-extension`.
- Tests run against temporary folders through `NOTTEE_PORT`,
  `NOTTEE_DATA_DIR` and `NOTTEE_CONFIG`. Google endpoints are replaced through
  `NOTTEE_GOOGLE_AUTH_URL`, `_TOKEN_URL`, `_DRIVE_URL`, `_UPLOAD_URL`.
- The hub starts the engine by itself. A test that wants no engine points
  `NOTTEE_ENGINE_PYTHON` at a file that does not exist (`test/hub.test.js`
  and the e2e runner do). Without that, a hub started by a test would start
  the real engine with the real models.
- `NOTTEE_MODEL_CMD` (a script for Node.js) replaces the download of a larger model.
- `NOTTEE_SETUP_CMD` replaces `engine\setup.cmd` for the setup the window
  starts. `test/hub.test.js` sets it, so a test never installs anything.
- v2 tests use `NOTTEE_ENGINE_PORT`, `NOTTEE_FAKE_AUDIO` (a folder with
  `mic.wav` and `system.wav` played as fake devices), `NOTTEE_FAKE_SPEED`,
  `NOTTEE_ENGINE_STUB=1` (stand-ins for Whisper and the speaker models),
  `NOTTEE_MODELS_DIR`, `NOTTEE_V2_SETTLE_MS`, `NOTTEE_V2_POLL_MS`,
  `NOTTEE_V2_RECOVER_MS` (how often an unclosed recording is tried again),
  `NOTTEE_JOB_STALL_S` and `NOTTEE_JOB_SILENT_S` (when a transcription counts
  as stuck). In stand-in mode a file `hang.test` holding a number in a
  meeting's audio folder makes that many transcription runs get stuck, and
  `crash.test` makes that many die with an exit code and no message; `skip.test`
  makes Whisper miss the line with that number.
  `NOTTEE_ENGINE_LOG=1` prints the engine's log. Test audio is made from
  Windows' built-in voices by `test/v2/make-speech.ps1` and `make_meeting.py`.

## Layout

```
server/index.js     HTTP server, API routes, request guard, SSE, Drive upload scheduling
server/store.js     one JSON file per meeting + a Markdown copy; merge, search, trash
server/format.js    Markdown / text / SRT rendering, Windows-safe file names
server/drive.js     Google OAuth (PKCE, loopback redirect) and multipart upload
server/config.js    nottee.config.json, defaults, what the GUI may see
server/public/      web GUI: index.html, app.js, app.css (plain modules, no build)
extension/src/      the extension source: content.js, background.js, popup.*
extension/manifest.chromium.json, manifest.firefox.json
extension/chromium/, extension/firefox/   GENERATED by build:ext, ready to load
connector/          the program the browser starts to connect the extension
                    (native messaging): connector.js, nottee-connector.cmd and the
                    two lists of extension ids, chromium.json and firefox.json
mcp/server.js       stdio MCP server: list_meetings, search_transcripts, get_transcript,
                    list_highlights, save_minutes_draft
test/hub.test.js    node:test suite
test/e2e/           Playwright runner and the simulated Meet page; menus.js for the menus,
                    versions.js for the texts of several models,
                    split.js for splitting a recording (needs engine/.venv)
server/private.js   closes nottee's folder in the profile to other accounts
server/log.js       a log file that starts again at 1 MB (engine-setup.log)
server/public/connect.js   the question whether a browser may connect
server/public/bar.js   the one progress bar: makeBar, moveBars, showWork, endWork
server/public/frame.js   the top of the app's window: which places take clicks
server/public/theme.js   loaded before the style sheet: puts theme, text size and
                    motion on the root of the page
server/public/appearance.js   those choices: the theme button, the Appearance tab
server/public/menu.js    the menus of the right mouse button, for every place
server/public/reader-menus.js   the menus of a recorded meeting's page (those of the other
                    places are at the end of app.js)
server/public/mini.html, mini.js   the page of the strip the app shows while recording
server/public/colors.js   the two sets of colours for speakers and marks
server/public/meet.js    the frame of a meeting's page, for both readers: the three parts,
                    their dividers, the tabs of the text, what scrolls
server/backup.js    backup and restore: the three checks, the copy, the manifest
server/v2.js        v2 on the hub: engine process, recording, transcription queue,
                    labels, people, retention, /api/v2 routes
server/undo.js      undo for names and lines, in memory; the voices' part is keep() and
                    put_back() in people.py
server/import.js    a sound file becomes a meeting; importer.py in the engine decodes it
server/split.js     one recording becomes several meetings, and back; what a push does afterwards
server/give.js      who says which words: cuts the lines, moves the turns; its editor is
                    server/public/words.js, its voice samples teach.py in the engine
server/clean.js     "Remove echo": the copies for listening; clean.py in the engine makes them
server/versions.js  one transcript for each model: the files of those not shown, the change
server/models.js    the models: which are here, the download of a larger one, the choice;
                    its window is server/public/models.js
server/ai-apps.js   connects the MCP server to the AI apps on this PC; its part of Settings is
                    server/public/ai-apps.js
server/zip.js       a ZIP file from a few texts (several meetings exported at once)
server/public/split.js   the panel for splitting a recording
server/public/find.js, import.js   "Find in this meeting"; the page for importing a file
server/minutes.js   minutes of a meeting: the draft, the approval
server/updates.js   newer versions: the check, the download, the start of an update
server/update-run.js   the helper that runs the installer after nottee has closed
server/public/updates.js   the update line in the side bar and its setting
server/v2view.js    reads a recorded meeting in the shape v1 code expects; no engine needed
server/public/minutes.js, actions.js   the minutes part of both readers; the Actions page
server/public/v2.js v2 GUI: recording bar, waveform reader, People, and the recording
                    parts of Settings
engine/nottee_engine/   the engine: api.py (loopback HTTP, token), recorder.py,
                    audio_io.py (WASAPI and fake devices), echo.py, transcriber.py,
                    speakers.py, people.py, pipeline.py (one process per transcription),
                    voices.py (who is who, from every second of speech), regroup.py
                    (sorts the voices again without transcribing), teach.py (voice samples
                    follow the owner's corrections), second.py (hears the parts without
                    words again), placing.py (whose
                    line it is, by its own voice),
                    overlap.py (where two people talk at once), clip.py (export
                    of a part of a recording), tracks.py (writing, joining and
                    cutting tracks without loss), splitter.py (one recording
                    into several)
engine/             setup.cmd, preflight.cmd, preflight.py, fetch_wheels.py
                    (downloads the packages so a download can be continued),
                    requirements.txt, requirements-tools.txt (pip and setuptools),
                    requirements-gpu.txt (NVIDIA runtime wheels)
engine/.venv/, engine/preflight-out/, engine/preflight-report.md   gitignored
test/v2.test.js     hub + real engine process on fake devices, stand-in models
test/engine.test.js runs test/v2/engine_test.py (121 Python unit tests)
test/v2/real-e2e.js the real-model run behind npm run test:v2-real
data/audio/<id>/    mic.flac, system.flac (or .opus), peaks.json, clusters.npz,
                    transcribe.log (error output of the last transcription run)
data/exports/, data/splitting/   work in progress: exported audio, a split that runs
data/people/        people.json and one .npz of voice embeddings per person
data/models/        Whisper and speaker models
data/               the owner's transcripts (gitignored)
docs/index.html, docs/guide/*.html, docs/assets/   the website, served by GitHub Pages
                    from /docs on main; docs/*.md are the project's notes, not the site
extension/store/    the pictures for the store listings (simulated meetings)
test/setup.test.js  the setup of the engine and what follows an update
test/split.test.js  splitting when something goes wrong; no engine needed
test/site.test.js   links, anchors and pictures of the website; one navigation
app/                the Windows app (C#, WinUI 3): Program.cs (one app per port),
                    Paths.cs, Hub.cs (hub child process, status, restart),
                    App.xaml.cs (tray icon, menu, notifications, self-test),
                    MainWindow.xaml(.cs) (the web GUI in WebView2), MiniWindow.cs (the
                    strip while recording), MarkKey.cs (the key that marks a moment), TrayIcons.cs,
                    Autostart.cs, Log.cs, build.cmd, nuget.config
app/.packages/, app/bin/, app/obj/, app/dist/   gitignored; dist holds nottee.exe
dependencies.json   the public list of everything nottee downloads or expects on
                    the PC: programs, pinned packages, models, the mirror
scripts/make-installer-deps.js   makes app/installer/deps.generated.iss from it
scripts/build-extension.js, pack-extension.js   behind build:ext and pack:ext
scripts/test.js     behind npm test: runs every test/*.test.js
scripts/make-loading-gif.js   draws the loading animation of the app's splash screen
scripts/build-number.js  the number of a build (UTC time), written to build.json by the installer's and the
                    Store's build; server/build.js reads it. A build not made by GitHub from a
                    tag is a "test build". nottee run from its source has no number
scripts/build-store.js   builds the package for the Microsoft Store (docs/STORE.md)
scripts/release-notes.js   checks a release tag against the files; the release text
eslint.config.js, ruff.toml, .editorconfig, .github/workflows/ci.yml   lint settings and CI
app/installer/      nottee.iss (Inno Setup script); out/ and deps.generated.iss are gitignored
app/build-installer.cmd, app/.tools/ (a local Inno Setup, gitignored)
```

## Rules that must hold

### Owner's data
- `data/` and `nottee.config.json` are the owner's meetings and settings (the
  config can hold a Google refresh token). Never commit, print, upload or
  delete them. Never point a test at them: always use the env vars above.
- Deleting a meeting moves it to `data/trash/`. Keep it that way.

### Hub
- No runtime dependencies. Ask before adding one.
- Listens on 127.0.0.1 only. `guard()` in `server/index.js` checks Host,
  Origin and Sec-Fetch-Site so other websites cannot reach the API. Do not
  add permissive CORS headers. Request bodies must be `application/json`;
  the one exception is `POST /api/v2/import`, which takes only
  `application/octet-stream` (both make a browser ask before another site may send).
- A browser extension (an `Origin` of `chrome-extension://` or
  `moz-extension://`) may only call `GET /api/health`, `POST /api/pair`,
  `POST /api/enter-code` and `PUT /api/ingest/:id` (`extensionMay()` in
  `server/index.js`). An unpacked extension has no fixed id to check, so
  nothing else is open to any of them, and the last two need a pairing.
- **Pairing.** The hub takes a meeting only from the window (the hub's key)
  or from a paired extension (`signedBy()`: the headers `X-Nottee-Ext`,
  `-Time`, `-Sign`, a signature over method, address, time and body). The
  pairing code from Settings is never sent; both sides derive the
  extension's key from it (`pairWith()` in `server/index.js`,
  `pairWithHub()` in `extension/src/background.js`). The extension pushes
  only after the hub signed a number it made up (`checkHub()`). The keys of
  paired extensions lie next to the hub's key and never reach the GUI.
  A refused push must stay visible: `unpairedPush` in the status, the side
  bar, the tray icon, the popup, the badge and the note in the Meet tab.
- A push must never overwrite a stored meeting that could not be read:
  `ingest()` reads through `Store.forIngest()`, not `get()`. In `write()` the
  JSON record is saved first; the Markdown copy may fail without stopping it.
- `PUT /api/ingest/:id` takes a full snapshot and merges by `seq`. It must
  stay idempotent: pushing the same meeting twice changes nothing.
- A title edited in the GUI (`titleEdited`) wins over later pushes.
- Secrets never reach the GUI: go through `publicView()` in `config.js`.
- Meeting ids are validated (`Store.validId`) before touching the disk.
- File names must be legal on Windows (`safeFileName`).

- **Connecting with one click** is the usual way to pair. The browser starts
  `connector/connector.js` (native messaging, name `in.nikz.nottee`), the
  connector asks the hub (`/api/pair/requests`, needs the hub's key), the
  window asks the owner (`server/public/connect.js`), and only the owner's
  yes there gives the extension a key. Never answer for the owner, never let
  an extension reach those routes, never send captions through the
  connector, and print nothing to its standard output. The extension asks by
  itself once; after "Not now" only a click asks again. The code stays for a
  nottee without an installer.
- **The extension's ids are in `connector/chromium.json` and
  `firefox.json`** and must match the manifests (`key`, `gecko.id`); a hub
  test checks it. A store that gives its own id needs that id added there. The
  Chrome Web Store's is `blobjoldhbdfnabdhljghmmimnhnkglk` (added in 1.9.2);
  its page is live since 28 December 2026 or earlier, with version 1.4.2.
  Microsoft Edge Add-ons gave it `obooobmhjaajmhdkjkeagghkmfmphbdp` (added in 2.0.1).
- The installer registers the connector under `NativeMessagingHosts` for
  Chrome, Edge and Firefox, and removes it. The owner agreed to these entries
  on 27 December 2026. They install no extension and set no policy.
- `NOTTEE_CONNECTOR_QUIET=1` keeps the connector from opening the app or a
  browser; every test sets it.

### Security audit
- `docs/SECURITY-2026-12-24.md` is the audit of 24 December 2026: what was
  checked, what was fixed and what is open. Read its "Open" list before
  changing the installer's rights, the hub's guard or the engine's token.
- **The hub's key.** Every `/api/` route needs the key (`X-Nottee-Key` or the
  cookie `nottee_key_<port>`), except the four an extension may call
  (`extensionMay()`). The key is a file only the owner's account reads:
  `%LOCALAPPDATA%\nottee\hub-<port>.key`, or `NOTTEE_KEY_FILE`, or
  `hub.key` next to the settings file when `NOTTEE_CONFIG` is set (every
  test). `server/private.js` closes that `%LOCALAPPDATA%\nottee` folder to other
  accounts at every start and replaces keys they could read; keep it before
  the key is read, and name accounts by SID, never by name. `app/Paths.cs` follows the same rule. A browser is let in only
  through `/enter?code=`, an address the hub gives out and that works once;
  never put the key itself into an address, a page, a log or an answer.
  `GET /api/health?nonce=` returns the nonce signed with the key; the app
  uses a hub only when that proof is right. Test helpers send the key
  (`hub.key`); a new route needs no extra code to be protected.
- An all-users install shares one meetings folder by design. Do not
  describe it as keeping its users' meetings apart.
- **No folder of the program is writable by other accounts.** An install made
  with administrator rights leaves `engine\per-user`; the hub
  (`engineState()` in `server/v2.js`), `engine\setup.cmd` and
  `engine\preflight.cmd` then keep `.venv`, `.wheels`, `setup.unfinished`
  and the pre-flight's output in `%LOCALAPPDATA%\<first line of that file>`.
  Never give `users-modify` on a program folder again.
- **Every Python package is pinned to one file** by
  `--hash=sha256:` next to its version. After changing a version run
  `engine\.venv\Scripts\python.exe engine\fetch_wheels.py --pin` on the
  requirement files. pip always runs with `--require-hashes`.
- What comes in through `PUT /api/ingest` is limited (new meetings per hour,
  lines per meeting, size). Keep the limits above what the extension sends
  after the hub was away (it holds 40 meetings).
- A path or file name that comes from a file somebody else may have written
  (`backup.json`, a restored meeting record) is checked before it is joined
  to a folder: `dataPath()` in `server/backup.js`, `plainName()` in
  `server/store.js`. On Windows a backslash separates too.
- The engine gets a new token at every start, and the hub asks nothing on
  the engine's port before its own engine said that it listens.
- The repository is public on GitHub. Never push without the owner saying
  so each time.

### Backup and restore
- Only by hand: `POST /api/backup/run` with `confirmed: true`, sent by the
  Settings page after it showed the checks. Never add a timer, a start-up
  run or any other automatic backup or restore.
- `inspect()` in `server/backup.js` runs the three checks (settings and
  version, dependencies, requirements) before every backup and every restore
  and changes nothing. A `block` stops the run.
- Nothing is erased. A backup moves files that left the data folder to
  `removed/` inside the backup. A restore moves what it replaces, and the
  settings as they were, to `data/trash/restore-<time>/`, and leaves meetings
  that are only on this PC alone.
- The backup is plain copies in the layout of the data folder. Keep it that
  way: it is what lets every version, and a person without nottee, use it.
- Compatibility: `backup.json` carries `format.version` and
  `format.minReader`. Raise `minReader` only when an older version really
  could not restore the backup; adding things needs no new number. Keys this
  version does not know, in `backup.json` and in the settings, are kept.
  Settings go through `migrate()` in `server/config.js`; raise
  `SETTINGS_VERSION` only when a key is renamed or changes its meaning.
- A backup holds the whole settings file (it can hold a Google refresh
  token) and the voiceprints, because the owner asked for a whole backup on
  24 December 2026. That is the one way voiceprints leave `data/people`, and
  only to the folder the owner chose. No secret may reach the GUI through
  the backup routes.
- A restore keeps this PC's `port`, `dataDir` and backup folder.

### Minutes
- `meeting.minutesDraft` (`text`, `at`, `from`, `edited`) and
  `meeting.minutes` (`text`, `approvedAt`) are written only by
  `server/minutes.js`. Only `approve()` makes minutes, and only the window
  calls it: the MCP server has no tool for it and must not get one.
- A draft is shown in the window only. The Markdown copy, Drive, the mirror
  folder and MCP get approved minutes.
- A draft the owner edited is never replaced by Claude; the owner discards
  it first. A draft is left out of the JSON download too.
- The hub is the only program that writes meetings. The MCP server hands a
  draft to the running hub and gives it the key only after the hub proved
  itself (`hubHoldsKey()` in `server/config.js`; `--open` does the same).
- Too long minutes are refused, never cut.

### Updates
- The owner asked for this on 27 December 2026: check at every start, download,
  one click to install. `config.updates.mode` is `install` (default), `tell` or
  `off`; with `off` no request is made. The privacy page, the README and the
  website say so: keep them true.
- **Never install without the owner's click**, and not while anything is
  recorded, transcribed, set up or backed up (`busy` in `server/index.js`).
- A test build (`trial`) is also offered the published version with its own number
  (`wanted()` in `server/updates.js`); a published build never is.
- The addresses are built from the version number, never taken from GitHub's
  answer. The installer is used only when its size and SHA-256 are those the
  release names; `server/update-run.js` hashes it again right before it runs. It
  lies in `updates\` next to the hub's key, a folder closed to other accounts.
- How it runs: `updates.install()` starts `update-run.js` on its own, the hub
  leaves with exit code 75 (`UPDATE_EXIT`), `app/Hub.cs` sees it and quits, the
  helper waits for both, runs the installer with `/SILENT`, writes
  `last.json` and starts nottee again, also when the installer failed.
  Nothing here runs elevated; the installer asks Windows itself.
- **The engine follows:** `outdated()` in `server/v2.js` compares the pinned
  packages with those installed. `followUpdate()` runs the setup once, at the
  first start after an update; the question before the update says so. At any
  other time the owner is asked first.
- Tests: a hub with `NOTTEE_CONFIG` set asks GitHub nothing unless
  `NOTTEE_RELEASES_URL` is set. `NOTTEE_RELEASE_FILES_URL` replaces the address
  of the files. `test/setup.test.js` covers the engine's part.
- Releases must carry `nottee-setup-<version>.exe` under exactly that name:
  installed copies look for it.

### Extension
- Edit only `extension/src/` and the two manifests, then run
  `npm run build:ext`. Never edit `extension/chromium` or `extension/firefox`.
- Manifest V3. The background script is a service worker in Chromium and an
  event page in Firefox: keep no state in globals (the one exception is the
  `serial()` write queue), use `chrome.storage.local` and `chrome.alarms`.
- Everything that depends on Meet's page is in the `MEET` object at the top
  of `content.js`. Prefer structure, ARIA roles and icon-font names
  (`call_end`, `closed_caption_off`) over Meet's obfuscated class names. When
  you change it, change `test/e2e/mock-meet.html` to match and run the e2e.
- Captions are switched on once per meeting and never toggled when their
  state cannot be read. If the user switches them off, leave them off.
- The extension sends captions only to the hub on this computer:
  `localHubUrl()` in `background.js` accepts `http://127.0.0.1` and
  `http://localhost` and nothing else. The store listing and the privacy
  policy in `docs/PUBLISHING.md` promise this.
- The extension stores every meeting itself and pushes whole snapshots. A
  meeting captured while the hub is down, or before the extension was
  paired, must arrive later without loss.

### Web GUI and popup
- Anything that came from a meeting (titles, names, transcript text) goes in
  with `textContent`, never `innerHTML`.
- No frameworks, no build step, no network fonts. The page must work offline.
- The served pages carry a Content-Security-Policy with `default-src 'self'`.

- **The theme is the owner's choice** (`config.appearance`: theme, text size,
  motion; the known values are `APPEARANCE` in `server/config.js`). `theme.js`
  puts it on the root of the page as `data-theme`, `data-size` and
  `data-motion` before the style sheet is read. `app.css` never asks Windows
  for its colours or its motion setting (`prefers-color-scheme`,
  `prefers-reduced-motion`): use those attributes. A hub test checks it.
  Whatever is drawn with the page's colours draws again on the `nottee-look`
  event. The app keeps the theme in `theme.txt` in its state folder for its
  frame and its splash screen.
- **The page of a meeting** is made by both readers with `meet.js`: `frame()`
  (top, below, text) and `textPanel()`. Each part scrolls on its own; in a
  narrow window the page scrolls as one (`.stacked`), so ask `meet.js` what
  scrolls and never use `ctx.main.scrollTop` for the text. The sizes are
  `config.appearance.layout`, cleaned by `layoutOf()` in `server/config.js`; 0
  means "not chosen". A size that does not fit is limited on the page and kept
  in the settings. Keep Play in sight at 1280 x 720 and at 840 x 560.
- **The browser's own menu never shows.** `menu.js` gives every place its own
  menu (`menuFor()`); a place without one gets the general menu. Every item of
  a menu must also be reachable with a button or a key, an item that cannot be
  used stays in the menu, grey, with its reason, and items that remove
  something come last. The planned menus are in `docs/PLAN-2.0.md`. A menu has
  no logic of its own: `reader-menus.js` calls `readerTools` (end of `v2.js`),
  the functions the buttons call. `test/e2e/menus.js` tries them.
- **Colours of speakers and marks come from `colors.js`**, never from a list of
  one's own. The set for colour-blind readers was calculated: change it only
  with the same calculation, for both themes.

### Website (`docs/`)
- Hand-written static pages: no build step, no script, no framework. The
  header, the guide's side navigation and the footer are repeated in every
  page; change them in all pages (`test/site.test.js` fails when the guide
  pages differ).
- It loads nothing from another site: no font service, no analytics, no
  embedded video. A project that promises "nothing leaves your machine" must
  not track its visitors. The test checks this.
- It says what the README says. When a feature, a limit or the list of what
  is tested changes, change the guide too; never claim more on the site
  than "Not yet verified" below allows.
- The pictures and the logo of the README are in `docs/assets/img/readme`, light
  and dark. GitHub draws the README; the installed copy has the text only.
- Screenshots and sample text show simulated meetings with made-up names
  (made with `NOTTEE_KEEP_TMP=1 npm run test:v2-real`), never the owner's
  meetings.
- `docs/guide/privacy.html#policy` is the privacy policy the store listing
  links to. Keep it word for word with the one in `docs/PUBLISHING.md`.
- Its address is `https://nottee.nikz.in/`, a subdomain of the owner's domain
  (`docs/CNAME`, and a DNS record the owner keeps in Cloudflare). The test
  checks that no page names another one. Change nothing in the
  owner's Cloudflare account unless the owner asks for that change.

### MCP server
- stdout carries only JSON-RPC, one message per line. Logs go to stderr.
- **AI apps** (`server/ai-apps.js`, the owner asked for it on 1 January 2027). Each app is
  connected in the way it offers itself: a bundle (`.mcpb`) that Claude opens, a link for
  VS Code, Cursor and LM Studio, the app's own command for Claude Code and Codex. nottee
  never writes into another program's settings; it reads them only to say "connected".
  Nothing is started without `agreed: true`, which the page sends after asking. The
  bundle holds only a starter with the path of nottee's own server, so an update of
  nottee needs no new one. Arguments for a `.cmd` file go through `throughCmd()`.
  `NOTTEE_AI_DRY=<file>` writes down what would be started and starts nothing: every test
  that presses these buttons sets it.
- It answers the `initialize` handshake and returns "method not found" for
  `server/discover`, which tells newer clients to fall back. Keep that.

### Windows
- The owner runs Windows 10. `.cmd` files need CRLF line endings.
- Do not add scripts that start nottee hidden at login or bypass PowerShell's
  execution policy unless the owner asks for exactly that. The owner asked for
  the Windows app on 23 December 2026: it may start at login, but only through
  the "Start at login" item the owner ticks in the tray menu (`Autostart.cs`,
  one value under the user's Run key). Nothing else may register a start.

### Windows app (`app/`)
- The app is a shell. It holds no meeting data and no rules: everything goes
  through the hub's HTTP API, and the web GUI stays the only GUI. Do not
  rebuild GUI screens in XAML.
- The hub must keep working without the app (`npm start`, the tests). The only
  hub code for the app is `nottee.home` (below) and `--managed` in
  `server/index.js`: the hub leaves
  cleanly when its standard input closes, so a recording is closed properly
  when the app quits or dies.
- Never record silently also holds with the window closed: the tray icon, its
  tooltip and a notification show a recording, a missing source and an engine
  that is not running. Keep that when changing `App.xaml.cs` or `Hub.cs`.
- The window has a smallest size (`KeepMinimumSize()` in `MainWindow.xaml.cs`:
  840 x 560, times the screen's scale, times Windows' text size). It and the
  720 pixel rule in `app.css` belong together: the app always shows the list
  next to the page. The logo, the menu and the recording box are never hidden,
  at any width (the e2e checks it).
- `PaintFrame()` and `PaintButtons()` in `MainWindow.xaml.cs` repeat five colours of `app.css`
  (`--paper`, `--surface`, `--ink`, `--muted`, `--line`) for the window's buttons and border.
  Change them in both places. The buttons take the colour of what the page shows
  under them: `frame.js` says whether that is the panel with the text (`panel`).
- **The strip** (`MiniWindow.cs`) is a second window with the hub's page
  `mini.html`; the big window is only hidden, so nothing typed in it is lost.
  `FollowRecording()` in `App.xaml.cs` decides once for each recording. It must
  show every warning of the recorder and a hub that does not answer. Its glass
  (`Surface()`) needs three things: the controller told that the window is
  active, a transparent page, and `DropGlass()` before the window closes (else
  the app crashes). `.mini.glass .strip` in `app.css` keeps 68% of the paper so
  that text can be read over anything: do not lower it. Its menu is the one menu
  drawn by the app, because it does not fit into the strip.
- **The key that marks a moment** is held only while a recording runs.
- **The splash screen** (`Splash` in `MainWindow.xaml`) shows from the start
  until the page says that it has drawn itself (`drawn()` in `frame.js`), at
  most 8 seconds after the page was loaded, and never in front of an error
  message. Its animation is `app/assets/loading-dark.gif` and `-light.gif`,
  made by `scripts/make-loading-gif.js` with the page's colours: run that
  again when `--paper` changes. Do not make a start last longer to show it.
- Keep a `DispatcherQueueTimer` in a field. One that only a local variable
  holds is cleaned up and stops (seen on 27 December 2026).
- The app has no title bar: the page is the top of the window, and Windows
  draws its own three buttons over the right corner. The app tells the page how
  high that strip is, `server/public/frame.js` answers with the places in it
  that take clicks, and the rest moves the window. Something new to click in
  that strip must be added to the list there, or it cannot be clicked. In a
  browser `frame.js` does nothing. The self-test commands `frame-dark` and
  `frame-light` report what Windows does with a press at each place.
- Closing the window hides it. Only "Quit" in the tray menu ends nottee.
- The window shows only the hub's own address. Any other address opens in the
  default browser (`MainWindow.xaml.cs`).
- A hub that already answers on the port is used and never stopped by the app.
- An installed copy keeps nothing of the owner's in the program folder. The
  installer writes the folder the owner chose into `nottee.home` there;
  `HOME` in `server/config.js`, `home_dir()` in `engine/nottee_engine/common.py`
  (and `engine/preflight.py`) and `Paths.Home` in the app read it, and the
  settings file and `data` live in that folder. Without the file everything
  is as before (the nottee folder itself). Keep the readers the same; the
  rule is written out above `home()` in `server/config.js` (valid UTF-8, the
  first line that is not empty, a full path with a drive letter or a network
  path, anything else counts as no file).
- **`dependencies.json` is the one place** that names what nottee downloads:
  the programs with their lowest and recommended versions, addresses, sizes
  and checksums, the pinned package files, the models and the package
  mirror. The installer's page "Programs nottee needs" is generated from it,
  the hub reads the mirror from it, and `test/hub.test.js` checks that the
  engine's own copies (`engine/preflight.py`) say the same. Change a version
  there, with its address and checksum from the maker's own site, never in
  the installer script. An offer without a checksum needs a `checksumNote`.
- **The installer brings no Node.js.** nottee runs on the PC's own. The page
  installs or updates Node.js, Python 3.11, the WebView2 runtime and the
  Visual C++ libraries only when ticked (the owner asked for this on
  24 December 2026), and shows the NVIDIA driver. A Node.js that is there
  is updated within its own line; one not put there by the Node.js
  installer is never changed. Only Node.js is required. A silent install
  installs nothing unless `/DEPS=required` or `/DEPS=all` is given. Node.js
  and the Visual C++ libraries make Windows ask for administrator rights:
  that prompt comes from their own installers, after the tick.
  A test copy takes `/DEPSFAKE=<ini file>` (what counts as found) and
  `/DEPSDRY=<report file>` (download and check, but install nothing): try
  the page with those, never by installing a program on the owner's PC.
- The installer (`app/installer/nottee.iss`) asks whether to install for the
  current user (the default, no administrator rights) or for all users (the
  owner asked for that choice on 24 December 2026; Windows then asks for
  administrator rights). The installer itself asks for those rights in no other case. In an
  install made with administrator rights nothing in the program folder is
  writable by the PC's users; the engine's environment is per user (see
  "Security audit"). The
  app itself is started as the ordinary user, never elevated. The installer
  never writes or deletes the owner's folder, refuses a
  program folder that holds `data`, `.git` or `nottee.config.json` or that is
  not empty and not an earlier nottee install (`ProgramFolderProblem`), uses
  `SuppressibleMsgBox` so a silent install never waits for a click, and
  refuses to run while the app runs (the `nottee-app-running` mutex in
  `Program.cs`, also held as `Global\nottee-app-running` for other login sessions). Uninstalling removes the start-at-login entry only when it
  points into that install. Try changes with `app\build-installer.cmd test`
  and `/DIR=` and `/HOME=` on a temporary folder, never on the real install.
- Package versions in `app/nottee.csproj` are pinned. Windows App SDK stays on
  the 1.8 line until 2.x is checked on Windows 10. Packages are restored into
  `app/.packages`, never into the user profile on drive C.
- Test the app with `--selftest <folder>` together with
  `NOTTEE_APP_SELFTEST=1` (the argument alone does nothing) and the env vars of the hub tests,
  plus `NOTTEE_APP_STATE_DIR` (logs and browser cache) and
  `NOTTEE_APP_RUN_NAME` (the name of the start-at-login entry; a test copy
  of the installer sets the same through `app\nottee.runname`), so a test
  never touches the owner's data, `%LOCALAPPDATA%\nottee` or their real
  start-at-login entry. Commands go in `<folder>\command.txt`, one at a time;
  outcomes are appended to `<folder>\results.log`. Three more: `NOTTEE_HOME`
  (the nottee program folder, when the app is not inside it),
  `NOTTEE_APP_NO_TRAY=1` (self-test: a start without a tray icon) and
  `NOTTEE_APP_DEVTOOLS=1` (developer tools in the window).

### Microsoft Store edition (`app/store/`, `app/Store.cs`)
- Read `docs/STORE.md` first. The same code, in a package: its program folder is
  read-only and changes its name with every update. Never store a path into it,
  and never write next to the program.
- `Store.cs` is the one place that decides where that edition keeps things.
  Everything started from the app reads `NOTTEE_USER_HOME`, `NOTTEE_STORE`,
  `NOTTEE_KEY_FILE`, `NOTTEE_APP_STATE_DIR` and `NOTTEE_ENGINE_HOME`.
- It asks GitHub nothing and asks Microsoft for no capability but
  `runFullTrust` and `microphone`. A test checks both.
- Nothing is submitted to the Store without the owner; they do it themselves.

## Working here

- Run `npm test` before calling any hub or MCP change done. Run the e2e after
  any change under `extension/src/`.
- Run `npm run lint` after a JavaScript change, and `ruff check .` and
  `ruff format .` after a Python change. Both must stay clean; the CI
  workflow (`.github/workflows/ci.yml`) runs them, the tests on Node 20, 22
  and 24, and checks that the built extension matches `extension/src`.
  It also builds the Windows app, runs Mozilla's `web-ext lint` on the
  Firefox copy and `zizmor` on the workflow files.
  `eslint.config.js` imports nothing on purpose, so there is still nothing
  to `npm install`. Ruff is a developer's tool and is not in the engine's
  requirement files.
- A change a user would notice gets a line in `CHANGELOG.md`.
- **Workflows** (`.github/workflows`): `ci.yml`, `codeql.yml` (code
  scanning), `packages.yml` (weekly check of the pinned Python packages; it
  only reports), `release.yml`. Every action is pinned to a commit; keep it
  so, and keep `permissions: contents: read` at the top of each file.
  Dependabot (`.github/dependabot.yml`) is given the actions only, never
  the Python packages or the NuGet packages.
- **A release is made by a version tag** (`v1.5.2`): `release.yml` builds
  the installer and the extension packages and makes a *draft* release;
  `scripts/release-notes.js` stops it unless the tag, `package.json`,
  `app/nottee.csproj` and `CHANGELOG.md` name the same version. Pushing a
  tag is publishing: never push one without the owner saying so.
  Published up to 2.2.0 (2 January 2027). 2.0.0 holds everything from 1.9.3 on;
  those versions have no release of their own.
- The owner prefers that you decide and move on. State the choice and the
  reason in one line instead of asking, unless the choice risks their data or
  cannot be undone.
- Report what was actually run. "Tested against the simulated Meet page" and
  "tested in a real meeting" are different claims. The same holds for v2:
  "tested on simulated meetings" is not "tested on a real call".
- Run `npm test` after any v2 change, and `npm run test:v2-real` after a
  change to the engine's transcription, echo or speaker code.
- The developer may use the GPU and record the computer's output on this PC
  for tests. The microphone is not to be opened by tests (the owner said so on
  20 December 2026): use the fake devices, or `micDevice: "none"`.
- Write for a reader who was not in the session: plain sentences, no
  shorthand, units on numbers.

## Not yet verified (as of 28 December 2026)

The list of pending tests. Take an item off only after it was really done, and
do not describe any of these as working. "Second PC" is the owner's PC with
Windows 11 and an RTX 3070, where versions 1.7.0 and 1.8.0 were installed on
27 December 2026.

**Real calls. The owner put these off on 27 December 2026 and does them later.**
- A real Google Meet call, recorded and transcribed from start to end: the
  extension has only run against the simulated page. First on the second PC,
  with the computer's sound only (Settings, microphone: "Do not record this";
  Windows has no microphone there, only "Stereo Mix", a copy of the
  computer's own sound). Ready for it: 1.8.0 is installed, Chrome is
  connected, the engine runs.
- The real microphone, and echo removal in the real room. The second PC needs
  a microphone first.
- A headset really plugged in, and a microphone really unplugged, during a
  call, with the recorder as changed in 1.3.3 to 1.3.5.
- Real people recognised across meetings; a recording longer than a few
  minutes with this recorder; Malayalam in real meetings.
- "Transcribe again" on the real meeting of 23 December 2026 (88 minutes,
  loudspeakers). It lies on the first PC. It was measured on a copy only.
- Firefox on a real call. The extension ran in Firefox 162 on the simulated
  page, as a temporary add-on.

**Can be done without a call.**
- The new speaker grouping (`voices.py`) on a real call, and on the two real
  meetings that lie on the first PC: it must not find worse groups there. It was
  measured on two podcasts only, and one person alone only on pieces of them.
- Recognising people by voice in a next meeting: nobody is in two recordings yet. (That
  names and voices lost with another text come back was checked in the installed copy on
  31 December 2026: 6 of 17 people had a voice before, 16 after.)
- Remove echo in the app's window; on another meeting than the one it was tuned on (by
  ear on 11 seconds of it); whether it helps where nobody has an echo.
- A transcription when the memory really runs out: real Whisper runs were broken off by a
  made-up error, because filling the owner's memory could end other programs.
- Silence and Mute in the app's window and on a real recording with its sound.
- The second pass on a real call, and how long it takes on the GTX 1080 Ti and without an
  NVIDIA card. It ran on copies of two podcasts; nobody has checked the added words by ear.
- Words of the microphone given to somebody else, in the app's window and with a guest who
  really spoke into it. Tried in a browser on made-up meetings and on a copy of the 39-minute
  meeting, whose microphone holds the owner and echo only as far as is known.
- Edit transcript, and the lists of choices, in the app's window at another text size, and
  Edit transcript on a real recording with its sound: tried in a browser only, on made-up
  meetings and with the word times of two podcasts.
- Changing between the texts of two models on a real recording, with the real models
  (stand-in models and a made-up meeting in a browser only).
- Short lines given by their own voice (`placing.py`): measured on the first 2
  minutes of two podcasts, which is also where its values were chosen.
- Release 2.0, phase 6: splitting a real meeting in the app's window. The sound
  of the 88-minute meeting was split on a copy (every sample the same); the
  whole feature ran on simulated meetings only. Leaving and joining a real
  call again after a split was not tried.
- Release 2.0, phase 5: importing a real recording from a phone, a very large
  file, undo of a name on a real meeting, all of it in the app's window
  (dropping a file there too). Tried on simulated meetings only.
- Release 2.0, phase 4 (the strip): the look of the glass (the trial of
  28 December 2026 could not be photographed, a screen saver was on), a real
  call, dragging with a mouse, the key on a real keyboard, two screens,
  Windows 11.
- Release 2.0, phase 3 (the menus) in the app's window and on a real meeting;
  exporting the audio from the list with a running engine.
- Release 2.0, phase 2 (the page of a meeting in three parts) in the app's
  window and on a real meeting. In a browser it was tried on simulated ones.
- Release 2.0, phase 1, in the app's window: the frame and the splash screen
  in a theme other than Windows' own, a right click (no browser menu), and
  Paste from a menu. In a browser all of it was tried on simulated meetings;
  the app was only seen to start in the chosen theme and to keep it.
- The one-click update to 2.1.0 or to 2.2.0, from GitHub; and from a test build to the
  published version with the same number (test builds made before commit `37115a7` are
  not offered it).
- Refusing the administrator prompt of an update: nottee must open again
  unchanged, with the reason. (The update itself was done, see below.)
- The engine really updated after an update of nottee (stand-in setup only).
- The store's copy of the Chrome extension in Brave (the copy loaded by hand is
  connected there), and in any browser on a real call.
- The Firefox extension from addons.mozilla.org (1.4.2, live on 31 December 2026):
  install it from there in Firefox and connect it to an installed nottee.
- The Edge extension from Microsoft Edge Add-ons (1.4.2, live on 31 December 2026):
  install it in Edge and connect it to an installed nottee.
- The Microsoft Store edition (live since 31 December 2026; package 2.1.0
  live on 1 January 2027): installed
  from the Store itself; a real call, real sound and the microphone in it; a PC
  without NVIDIA. See `docs/STORE.md`.
- The one-click buttons for AI apps in the apps themselves: Claude's installation window
  with nottee's bundle, VS Code's question, Cursor, LM Studio, and the Store edition's
  server behind any of them. The commands of Claude Code and Codex were run with
  settings folders of their own, and added nottee.
- A larger Whisper model on the GTX 1080 Ti and on a PC without NVIDIA.
- A real Google Drive upload (only the local stand-in).
- `start-nottee.cmd` on Windows.
- Nottee starting at a real login (the menu item was switched on and off).
- The click in a browser starting nottee when it is not running.
- Whether Pause and Continue work in the setup of the engine on a full
  download. The full download itself ran from start to end on the second PC,
  in an installed copy, in about 10 minutes.
- The web GUI in Firefox, and with a screen reader.
- Minutes, Actions, highlights, audio export and a backup, on a real
  recording. They ran on simulated meetings only.
- The full list for v2 is under "Not verified" in `docs/PLAN-v2.md`.

**Done on the second PC on 28 December 2026, with 2.0.0:** the extension from the
Chrome Web Store (1.4.2) installed in Chrome and connected with one click. The
browser connected on 27 December 2026, noted then as Chrome, was Brave: so
connecting in Brave, with the copy loaded by hand, was done that day.

**Done on 28 December 2026, told by the owner:** the update from 1.9.2 to 2.0.0 on
another PC, from GitHub. How it went in detail was not looked at.

**Done on the second PC on 28 December 2026:** the first one-click update from
GitHub itself, 1.9.0 to 1.9.1, on an install for all users. 17 seconds from the
click until the page was drawn again; the settings, the engine and the
connection to Chrome were kept, and the downloaded installer was removed.

**Done on the second PC on 27 December 2026:** the installer downloaded and
run by the owner, for all users; the update from 1.7.0 to 1.8.0; the engine
set up inside the installed copy; the owner's own browser (Brave) connected with
one click; the folder with the keys closed, where another program's accounts
could read it before.

## v2 constraints (details in `docs/PLAN-v2.md`)

- Target GPU is a GTX 1080 Ti. It has no usable float16: use `int8` or
  `float32` compute types for Whisper.
- CUDA 13 and PyTorch from 2.15 do not support this GPU. Use the CUDA 12
  runtime with cuDNN 9, pin every Python package, and do not add PyTorch.
  Speaker models run on the CPU through ONNX.
- cuDNN stays at 9.10.2 (`nvidia-cudnn-cu12==9.10.2.21`). NVIDIA removed this
  GPU generation in cuDNN 9.11.0. Never raise it, and never let pip pick it.
- `engine/requirements.txt` and `requirements-gpu.txt` pin every package,
  including indirect ones. Change a version only after checking PyPI and the
  vendor's documentation, and re-resolve the whole set.
- There is no captions-only mode (decision D9 was withdrawn on 24 December
  2026). Do not bring back `config.mode` or a switch. v2 code lives in
  `engine/` and in its own hub and GUI modules; caption `entries` are never
  rewritten by v2.
- Models are downloaded only after showing the size and getting a yes.

### v2 rules that must hold

- **Captions and transcript.** Caption `entries` are never rewritten by v2;
  the Whisper `segments` are stored next to them. Anything that reads a
  meeting for people (Markdown, search, exports, Drive, MCP) goes through
  `store.effective()`: the transcript when there is one, otherwise the
  captions.
- **Three texts, one order** (R5 and R6 in `docs/PLAN-2.0.md`): final,
  transcribed, captions. `textsOf()`, `textVersion()` and `whyNoText()` in
  `server/v2view.js` are the one place that knows them; the hub's
  `/api/meetings/:id/text` and the MCP server use them. The transcribed text
  never shows a check, a name or a cut. A missing text is answered in words.
- **A meeting that could not be recorded is kept.** It holds its captions and
  `v2.state` `not-recorded` with the reason, and the plain reader in `app.js`
  shows both. Never drop it silently.
- **The caption side does not depend on the engine.** `server/v2.js` is
  reached only through `/api/v2`, the `store` events and `onTranscribed`.
  `app.js` calls `v2.js` only at the hooks marked "v2 hook". If the engine is
  absent or dies, caption capture keeps working (there is a test for it).
- **The engine** listens on 127.0.0.1, requires the token the hub gave it, and
  refuses any request that carries an `Origin` header. It only accepts folders
  inside the data folder. Do not add a way around either check.
- **Engine setup from the window.** `POST /api/v2/setup/start` runs
  `engine\setup.cmd auto models` and writes its output to `engine-setup.log`
  in the log folder; the window gets only the progress and the reason of a
  failure. It
  must carry `agreed: true`, which the page sends only after showing the
  download sizes and getting a yes. While it runs the engine is stopped,
  `startEngine()` refuses, and a meeting that starts is marked as not
  recorded with that reason. `setup.cmd` without arguments must keep asking.
  "Continue" after a pause or an error in the same window sends `agreed`
  without asking again; an unfinished setup found after a restart asks again.
- **An unfinished setup is not an installed engine.** `setup.cmd` leaves
  `engine\setup.unfinished` from its start until the packages are installed
  and load. While the file is there `installed()` in `server/v2.js` is false
  and the engine is not started. The hub writes the same file when an
  engine cannot load a package. Do not start an engine past it.
- **Packages are downloaded by `engine/fetch_wheels.py`** into
  `engine\.wheels`, in pieces of 8 MB fetched 16 at a time (one connection
  to the package server gave 80 kB/s on the owner's 34 Mbit/s line). Each
  piece is its own `.part.<n>` file and is continued with an HTTP range; a
  joined file gets its name only after it matches the SHA-256 that pypi.org
  publishes. The packages are installed from there with `--no-index`. The
  script uses only the standard library and pip's own copy of `packaging`.
  pip's own download stays as the fallback. Pausing is ending the setup's
  processes; nothing is suspended.
- **The package mirror is the owner's tick for one run.** The window
  sends `mirror: true` only when its box is ticked; the hub then sets
  `NOTTEE_PACKAGE_MIRROR` for that setup. Never switch it on by default or
  remember it. The checksum check against pypi.org must stay: it is what
  makes a mirror safe to use.
- **Browsers.** nottee does not look for browsers and opens none (the owner
  had that removed on 27 December 2026). It links to the guide and opens the
  extension's folder. Do not add registry or policy writes that install the
  extension: they work only for store-published extensions and need
  administrator rights. The owner has not asked for that.
- **One Settings page.** There is no Setup page (`#/setup` leads to
  `#/settings`). It shows choices and plain status only: packages, drivers,
  paths and output belong in the log file. The parts that change by themselves
  are drawn on their own (`redrawSettings()` in `app.js`), never by drawing the
  page again, so that nothing typed is lost.
- **Settings has five tabs** (`TABS` in `app.js`): Recording, Connections, Files
  and backup, Engine and updates, Appearance; `#/settings/<tab>` leads to one.
  All five are on the page and four are hidden, so changing tabs keeps what was
  typed. The choices of Appearance are saved the moment they are made. A
  tab is marked when something in it waits for the owner or is not saved
  (`markTabs()`). Keep each tab short: steps that are followed once are folded
  away; a warning about private data is never folded away.
- **Progress.** Everything that takes a while uses `bar.js`, with a number only
  when the number is real (`moving: true` otherwise), and is in the side bar
  too. `fetch_wheels.py` prints `PROGRESS` and `preflight.py` prints `MODELS`
  lines for it. Whisper's `model.bin` is downloaded in pieces that are kept, with
  the functions of `fetch_wheels.py`: huggingface_hub keeps nothing of a file it
  did not finish.
- **Recording parts.** `merge_parts()` in `recorder.py` removes nothing
  before its replacement is on disk, and stops the join of a track whose
  part cannot be read. The hub collects a recording that was not closed
  normally through `POST /record/recover` (`recoverRecording()` in
  `server/v2.js`); it never writes such a meeting off as not recorded while
  parts may be on disk. Do not flush or sync files in the capture loop: a
  short wait there shifts a track (measured on 24 December 2026).
- **A late chunk is not missing sound.** `Track.drain()` in `recorder.py`
  holds a chunk that arrives late for `HOLD_S` and puts silence in front of
  it only when the chunks after it do not catch up. Putting silence in at
  once moved the microphone track 90 times in one real meeting. Keep the
  two unit tests for it.
- **A changed default output device is followed.** The watcher thread asks
  Windows which device is the default (`default_endpoint()`), never the
  capture loop itself. Only a track set to "the Windows default" moves; a
  device the owner chose by name is kept. The move is the note
  `system-moved` on the meeting, not a warning. A track without a device
  is opened again with a fresh device list when Windows names another
  default for its kind. That reopening closes every stream for a moment,
  so it must stay tied to such a change and never run on a timer.
- **The echo delay changes within a meeting.** `echo.py` follows it in
  windows (`delay_track()`); never go back to one delay for a whole
  recording. `CLEAR_PEAK`, `ECHO_WINDOWS`, and `OWN_SHARE` and `OWN_WORDS`
  in `pipeline.py`, were measured on a real meeting (`WORD_ECHO`, `WORD_OWN` and
  `LINE_ECHO`, which cut and drop lines by the echo in each word, on two): change them only with
  a measurement.
- **Labelled.** A meeting is marked as labelled by itself only when the
  owner confirmed a name for every speaker group (`markLabelled()`); a name
  put there by voice does not count.
- **Never record silently.** A recording that starts after its meeting did
  is marked `late-start`. The computer's sound going quiet for 5 minutes
  after it had sound is warned about as `system-quiet` (the microphone is
  left out: it is quiet while the owner listens). A source that is absent, silent for the first
  minute or lost shows a warning in the recorder status, in the GUI and on the
  meeting (`audio.warnings`). "Off" is only for a source the owner switched
  off in Settings.
- **Voiceprints** stay in `data/people`, are never uploaded (Drive gets the
  Markdown only; a backup the owner starts copies them to the folder the
  owner chose), and deleting a person removes the `.npz`, every
  reference in every meeting and the samples of that speaker in the meetings'
  `clusters.npz` (`forget_clusters()`). What lies in the trash is not touched. An automatic label adds no samples until the
  owner confirms it.
- **Audio** stays lossless until a meeting is marked as labelled. After that
  only the retention setting may compress or delete it. Deleting a meeting
  moves its audio folder to `data/trash/` with it.
- **Labels** live on `meeting.clusters`; `denormalize()` in `server/v2.js`
  copies them onto the segments. Change labels only through `mutate()` there.
- **Checked lines.** The owner's verdict on a line is `segment.review`
  (`choice`, `text`, `whisper`, `captions`, `at`), written only by
  `reviewSegment()` in `server/v2.js`. Whisper's `segment.text` is never
  overwritten by it, and a re-transcription must keep the checks (moved to
  the new line or to `meeting.reviewArchive`). They are the training data
  planned for v3.
- **Highlights.** The owner's marks on lines are `meeting.highlights`
  (`track`, `start`, `end`, `kind`, `note`, `text`, `at`), written only by
  `setHighlight()` in `server/v2.js`. A highlight holds the track and times
  of its line, never the line's number, so transcribing again keeps it
  (`highlightLine()` in `server/v2view.js` finds the line). It changes no
  segment and no caption entry. The Markdown copy lists the highlights of
  lines that are not trimmed away (`highlightLines` from `asCaptionShape()`).
  `done` (a time) is only for an action item or a question, written by
  `setHighlightDone()`; a mark that changes its kind starts open again. The
  Actions page reads all of them through `allHighlights()`.
- **Marked moments.** `meeting.moments` (`t` in seconds on the recording's
  clock, `at`, `placed`) is written only by `markMoment()` in `server/v2.js`
  during a recording. `placeMoments()` turns each into one highlight when a
  transcript arrives, once (`placed`), and never replaces a mark of the owner.
- **Live levels.** `/record/status` hands out the newest levels of each track
  (`recent`, `peaks`). They are read from the list the recorder keeps anyway;
  add nothing to the capture loop for a picture.
- **Export audio** makes a new file and never touches the recording. The
  engine writes it to `data/exports` in a process of its own (`clip.py`);
  the hub serves it under a random name and removes it after 15 minutes,
  with its meeting, when it closes, and at the next start. That folder is in no backup.
- **Two voices at once.** `meeting.overlaps` is a list of `{ start, end }`
  in seconds: where two people talk at once on the system track, found by
  `engine/nottee_engine/overlap.py` with the segmentation model. It only
  marks lines in the reader (`twoVoices` on a line, `markTwoVoices()` in
  `server/v2.js`); the Markdown copy, search, exports, Drive and MCP do not
  show it, and it changes no audio, segment or caption. A missing key means
  "not known", an empty list "none". A meeting without the key is searched
  once when it is opened (`findOverlaps()`, through the engine's
  `POST /overlaps`, which runs a process of its own), never while a meeting
  is being recorded or transcribed. The numbers measured on the two real
  meetings (2.8% and 6.2% of the others' speech) are why nottee marks and
  does not separate: do not add a separation model without a new
  measurement.
- **Undo.** A new change of names or lines goes through `undo.labels()` or
  `undo.line()` in `server/undo.js`, or it cannot be taken back and undoing an
  older one would destroy it. Voices are kept in the engine's memory only,
  never on disk; deleting, joining or renaming a person forgets them all.
  `put_back()` refuses when the library changed in between. Keep both.
- **Split.** Only the owner splits; nottee offers places. The order in `split()`
  of `server/split.js` is what keeps a recording safe: the engine makes the
  parts in `data/splitting` next to the original, then the original's sound
  goes to the trash, then everything else happens without waiting in between.
  A journal there lets `recover()` take back a split that was cut off, and
  `settle()` move the voice samples to the parts later when the engine was
  gone. A new list with times on a meeting must be added to `takePart()`, or a
  part keeps the times of the whole. `meeting.splitFrom` (`chain`, `seq`,
  `ended`) is how `route()` knows a push for a meeting that was split: it must
  not be made anew, late lines go to their part, and a call that goes on
  becomes a new meeting. Late lines are written once for each part, never one
  by one. A journal is used only when it says what this program writes
  (`believed()`), because it names folders that are moved or removed.
- **Sound without loss** (`engine/nottee_engine/tracks.py`). A FLAC file is
  written in blocks and read back and compared before anything is removed.
  A single finished part is renamed, not encoded again. An Opus track is cut by
  copying its packets, on a grid of 20 ms, with ten packets of lead-in that the
  header tells players to leave out. Never decode and encode a compressed
  track again. A file that does not say its length was never closed: it goes
  through `_read_audio()`, never through `read_blocks()`.
- **Import.** The hub never opens a path that a request names: the window
  sends the bytes. `importer.py` opens only the container formats in
  `FORMATS` and lets the decoder open no other file, because a playlist could
  name one. The sound is the system track (`platform: 'import'`), so that its
  speakers are told apart. A file that fails leaves nothing behind.
- **Find** marks words with CSS highlights and changes no node of the text.
- **Listening aids change nothing.** Speed, "Skip silence", hearing one
  speaker alone and skipping a speaker only move the playhead in the reader
  (`skipTarget()` in `server/public/v2.js`). They store nothing on the
  meeting and never make a cut. Voices on the system track cannot be
  separated: do not describe "hear only" as separating people who overlap.
- **Captions in the reader** come from `alignCaptions()` in
  `server/v2view.js`, which only reads `entries`. Take caption times from
  `captionSpans()`: the `end` Meet reports can be far too late.
- **Trimming is non-destructive.** The owner's cuts are `meeting.cuts`, a
  list of `{ start, end }` in seconds on the recording's clock, written only
  by `setCuts()` in `server/v2.js` (cleaned by `cleanCuts()` in
  `server/v2view.js`). A cut never changes the audio files, `segments`,
  `entries` or the checks, and transcribing again keeps it. `lines()` marks a
  line `cut` when more than half of it lies inside cuts; `asCaptionShape()`
  leaves those lines out, the reader shows them struck through. The reader
  edits cuts as a draft and stores them only on "Save trim".
- **Speaker groups.** The splitter alone gives one real person many groups;
  `Speakers.regroup()` joins them by voice. Its thresholds at the top of
  `speakers.py` were measured on one real meeting (see the plan). Change them
  only with a measurement, and prefer too many groups over too few.
  `Speakers.group()` then listens to every second (`voices.py`, spectral
  clustering). Without a number from the owner its result is used only when it
  finds more people than `regroup()` did; with one, it alone decides. Its values
  were measured on two podcasts. The recordings, the checked moments and the
  scripts for that are in `test/voices`, which is private and in no commit:
  never add it to git, and never describe the owner's recordings in public files
  beyond their numbers.
- **Whose line it is.** `placing.py` compares each line of up to 2.5 seconds with
  the voices and overrules the turns only when somebody else is much nearer
  (`CLEAR`). The values were measured on lines the owner corrected (in
  `test/voices`): change them only with `place_check.py` there. `segment.unsure`
  marks a line that could be somebody else's; the owner's answer (`moveSegment()`,
  also for "right") takes it away. `segment.moved` is the owner's word: `keepMoved()`
  carries it over when the voices are sorted or the meeting is transcribed again.
  Never cut a line at a word without a length: Whisper gives many such words
  when it translates.
- **Silence** (the owner asked for it on 1 January 2027). Words given to nobody are lines
  with `silent`: they stay in the record, and `server/v2view.js` leaves them out of all
  three texts, highlights and captions (`spoken()`, `silentCaptions()`). Whatever is made
  to show or hand out a text must go through that file; Edit transcript (`words()` in
  `give.js`) is the only place that shows them. The JSON download leaves them out too, a
  backup does not. `meeting.silences` keeps the places on the recording's clock, so that a
  new text is silent there (`applySilences()`). There is no track for silence: the owner
  did not want one. A silent stretch is in no voice sample (`unlearn()`). A line that is
  one piece (corrected, or without word times) goes as a whole once a part of it is muted
  with its words. A new place that keeps a copy of words (a highlight does, a checked line
  does) must be added to `withoutSilent()`, which makes the JSON download. A recording that
  is put back together keeps the silences of its parts (`keepSilent()`).
- **Mute** is `meeting.mutes` (`start`, `end`, `track`, `words`), written only by `mute()` and
  `unmute()` in `give.js`. The player and `clip.py` leave the sound out; no audio file is
  changed, and Whisper still hears it. So never call it erased: the window says that the
  recording still has it.
- **Remove echo** (`server/clean.js`, `clean.py`; the owner asked for it on 1 January 2027)
  runs only when the owner presses the button. It never changes, moves or replaces the
  recording: `mic.clean.opus` and `system.clean.opus` lie beside it and
  `meeting.audio.clean` names them. They are for playing and exporting only: never give
  them to Whisper or to the speaker models, because the cleaning changes voices (likeness
  0.81 at the chosen strength). Your track loses the loudspeakers (`echo.py`); the others
  lose room sound, for which there is no clean reference. `STRENGTH`, `FLOOR` and `DIES_S`
  were chosen by the owner's ear from three: change them only the same way. A recording
  that grows, is split or whose sound is deleted loses the copies. The process is not in
  the queue of transcriptions and uses half of the processor at a low priority.
- **Edit transcript** (`server/public/words.js`, `server/give.js`; the owner designed it on
  31 December 2026). Every word lies under its sound, one track for each speaker; words
  move only up and down, and nothing is stored before one Save. A click on a name plays that
  track alone (`skipTo()`, by the tracks as they are now), one on its number moves words. `assign()` checks
  everything before it changes the record, cuts lines only between words and never
  changes a word. A line whose text the owner corrected is one piece. A new speaker made
  by hand is never recognised as somebody who is in that meeting (`newGroup()`). What is
  not saved is kept while another page is open. `measure()` keeps a word at its sound:
  its values were measured on two podcasts, change them only with a measurement. Only
  the words in view are elements; keep it so (a meeting has more than 10,000).
- **Where a word was recorded and who said it are two things** (the owner asked for it on
  2 January 2027). `segment.track` never changes. A line of the microphone with a `cluster`
  is somebody else's; a line of the computer's sound with `mine` is the owner's. Ask
  `isMine()` in `server/v2view.js` (`line.mine` on the page), never `track === 'mic'`, for
  "is this the owner". The track decides what is played, muted, heard again and matched with
  captions. Turns and voice samples belong to the computer's sound: words from the
  microphone change neither (`follow()` in `give.js`), and words that become the owner's
  leave the samples. Somebody heard at the microphone only has a group without samples;
  `becameIn()` in `server/v2.js` takes them along, with their name, when the groups are made
  anew. "Listen again" on the microphone removes the echo first, as the transcription does.
- **The second pass** (`second.py`, the owner asked for it on 31 December 2026). A part
  where somebody speaks and no word is near is heard alone and with 4 seconds around
  it. Only what both say nearly the same is added (`segment.second`); the rest is
  `meeting.missed`, shown in Edit transcript and nowhere else. Whisper invents sentences
  where it understands nothing, so never add more than that: `SAME` and `LEAST_WORDS`
  were measured on 70 parts, change them only with a measurement. `config.engine.secondPass`
  is null until the owner chooses, and then follows the graphics card (`secondPass()` in
  `server/v2.js`). The rule for a skipped part is in two places, `skipped()` there and
  `gaps()` in `server/give.js`: keep them the same.
- **Words the owner added** are lines with `added` (and `moved`), written only by `assign()`.
  They belong to the recording: `keepAdded()` takes them into a new text, unless that has
  words of its own there; then they go to `meeting.reviewArchive`. "Listen again"
  (`listenAgain()`) stores nothing and never runs while something is recorded or transcribed.
- **Corrections teach the voices.** `learn()` in `server/v2.js` lets the voice samples
  follow moved words and lines: not from less than 1 second (0.6 when nothing else is
  known of that speaker), not where two people talk. A correction stands also when the
  engine is not there. Measured on 84 corrected lines of two podcasts: it did no harm,
  and those lines were right before too (83 of 84), so do not claim that it makes
  nottee better at them.
- **The lists of choices are drawn by the page** (`appearance: base-select` in `app.css`).
  The system's list is a window that WebView2 puts in the wrong place when the text size
  in Windows is not 100%. Do not go back to it.
- **One text for each model** (`server/versions.js`, the owner asked for it on
  31 December 2026). The meeting's record holds the text that is shown, and
  everything reads that one. The others are `version.<model>-<task>.json` in the
  meeting's audio folder, with `clusters.<model>-<task>.npz` and `.json`, and
  `meeting.versions` lists them. A field of the record that belongs to a text and
  not to the recording must be added to `FIELDS` there. Highlights, cuts, moments,
  overlaps and minutes belong to the recording. `park()` sets the voice samples
  aside before a run writes new ones; every way a run can fail must end in
  `backToOldVoices()`. Names and voices do
  not depend on a text: `carriedNames()` gives a confirmed name to the group that speaks at
  the same times (never when the voices are sorted anew: then the owner said that the
  groups were wrong), and `followNames()` lets the samples follow. A sample of a speaker
  who is only named in a hidden text is held under `<text>:<group>` (`hold()` in
  `people.py`), so that it never mixes with a group of the text that is shown.
  `bringNames()` does it once for each hidden text (`v2.namesFrom`) when a meeting is
  opened. A name that was carried never marks a meeting as labelled by itself. Deleting or joining a
  person reaches the hidden texts too. The parts of a split get the shown text only.
- **The choice of a model** is `config.engine.model`; `server/models.js` lists,
  downloads, chooses and removes. Only a Whisper model can be chosen. The voice
  model is fixed: with another one every stored voiceprint would be worthless.
  Models are listed in `dependencies.json` (`id`, `purpose`, `optional`) with a copy
  in `engine/preflight.py`. `download.unfinished` in a model's folder means that
  its checksum was not right yet: never use such a model. `medium` stays, and
  `usable()` falls back to it. What the Models window says about speed, memory
  and quality was measured: change it only with a measurement.
- **"How many people spoke?"** is `meeting.speakerCount` (people on the
  computer's sound, without the owner), written only by `sortVoices()` in
  `server/v2.js`. It runs `regroup.py` as a job of the engine, without Whisper.
  `v2.sorting` marks such a job: whatever goes wrong, `keepSpeakers()` leaves the
  transcript and its speakers as they were, and nothing is transcribed again. A
  line the owner checked is never cut or joined. `segment.whole` says which
  pieces were one line of Whisper's, `turn.cut` which turns nottee cut itself.
- **When the memory runs out** (`_make_room()` in `transcriber.py`). "CUDA out of memory" often
  means that Windows has nothing left to give out (RAM and page file together), not that
  the card is full: the failure of 1 January 2027 was logged by Windows in the same second.
  So both are looked at (`memory_left_mib()`). Whisper's memory is given back, the run waits
  (`NOTTEE_MEMORY_WAIT_S`, 180 seconds) and goes on from its last line; after 3 waits, or when
  nothing comes back, the processor does the rest. Work that runs next to a transcription must
  be small: `clean.py` works on 16 bands at a time for that reason (0.8 GB; it was over 4).
- Transcription runs in its own process (`python -m nottee_engine.pipeline`).
  Keep GPU work out of the API process, which also runs the recorder.
- **A transcription must never be shown as running when it is not.** The
  engine ends a process that stops getting anywhere (`Jobs._watch`), the hub
  drops a job whenever its engine stops (`onEngineLost`, `resumePending`), and every such case leaves a reason on `meeting.v2.error`.
  Stopping or restarting a transcription never touches the audio.
- Stand-in mode (`NOTTEE_ENGINE_STUB=1`) must keep working without any model
  file or GPU: `npm test` depends on it.
- Python 3.11 in a virtual environment inside the repo (gitignored).
- Record microphone and system output as two separate tracks. Never keep
  recording silently when one source fails: show it.
- The engine is optional. If it is absent or broken, v1 capture must keep
  working.
- Voiceprints are biometric data: local only, never in the Drive upload, and
  deletable per person.
- The pre-flight (`engine/preflight.cmd`) stays the way to check a PC. Its
  results for this PC are in the plan under "As built".
- Meetings mix English and Malayalam and the owner wants the transcript fully
  in English: Whisper's translate task with per-segment language detection
  (see "English transcript from mixed speech" in the plan).
- The owner uses loudspeakers, so the microphone track also holds the other
  people: echo removal is part of Phase 3, not Phase 6.
- Audio retention is a setting with four choices, default "Keep all
  compressed" (see the plan). Audio stays lossless until a meeting is
  labelled. Never delete audio outside what that setting says.
