# nottee 2.0: roadmap

Written on 28 December 2026, after version 1.9.2. The owner agreed to this
plan on that day. "2.0" is the release number. It is not "v2": that name is
used in the code and in `docs/PLAN-v2.md` for the recording side, which
exists since version 1.0.

Release 2.0 changes how nottee looks and is handled. It changes nothing in
how a meeting is recorded, transcribed or stored: no key of a stored meeting
is renamed, and a meeting written by 1.x opens in 2.0 as it is.

## Decisions

| | Decision | Decided |
|---|---|---|
| R1 | The window becomes a small borderless strip while a recording runs, with a glass surface where Windows offers one. | 28 Dec 2026 |
| R2 | A right click never shows the browser's own menu in a nottee window. Every place has a menu of its own, planned below. | 28 Dec 2026 |
| R3 | The theme (as Windows, light, dark) is the owner's choice, with a button at the top and an Appearance tab in Settings. | 28 Dec 2026 |
| R4 | The meeting page has panels that can be resized: the waveform with the analysis and the details under it, and the text in a panel at the right with three tabs. | 28 Dec 2026 |
| R5 | A meeting has up to three texts: **final**, **transcribed** and **captions**. Each of them may be missing. | 28 Dec 2026 |
| R6 | **The final text comes first.** Wherever nottee hands out one text of a meeting, it is the final one; without it the transcribed one; without that the captions. | 28 Dec 2026 |
| R7 | The MCP server can fetch each of the three by name, and says which of them a meeting has. | 28 Dec 2026 |
| R8 | Each phase gets its own version number (1.10, 1.11 and so on) and its own commit. Nothing is pushed, tagged or released before 2.0.0, which has all of them and the list under "Must be right". | 28 Dec 2026 |

## The three texts (R5, R6)

| Text | What it is | Where it is stored today | Missing when |
|---|---|---|---|
| **Captions** | The lines Google Meet showed, with the names Meet gave. | `meeting.entries` | No captions arrived (a manual recording, captions switched off). |
| **Transcribed** | What Whisper wrote from the recording, with the speaker groups. Never changed by the owner. | `meeting.segments`, `meeting.clusters` | The meeting was not recorded, or is not transcribed yet. |
| **Final** | The owner's version: the transcribed text with every checked or corrected line (`segment.review`), the confirmed names and the trim (`meeting.cuts`) applied. | Made from the above when it is read (`asCaptionShape()` in `server/v2view.js`) | There is no transcribed text. |

- The final text exists as soon as a meeting is transcribed. Before the owner
  changed anything it reads like the transcribed text; every check, name and
  cut then shows in it and never in the transcribed text.
- **Order (R6):** final, then transcribed, then captions. `store.effective()`
  already follows it and stays the one way to read a meeting for people: the
  Markdown copy, search, the exports, Drive, the mirror folder, minutes and the
  default answer of the MCP server.
- In the reader the tab that opens is the first of the three that exists, in
  the same order. A tab without text stays in its place and says why it is
  empty.
- Nothing new is stored for this. The three are read through one place,
  `textsOf()` and `textVersion()` in `server/v2view.js`, next to `effective()`; the hub's API and the MCP server
  both use it.

**A recording does not always exist.** nottee keeps a meeting that could not
be recorded, with its captions and the reason (a rule in `CLAUDE.md`). On such
a meeting the centre panel shows the reason and the text panel takes the room.

## Phase 1: themes, Appearance, the base for menus (1.10)

**Theme**
- `config.appearance.theme`: `system` (the default, as Windows), `light`,
  `dark`. The page carries the result as `data-theme="light"` or `"dark"` on
  its root; the style sheet no longer asks Windows directly.
- A small script that is loaded before the style sheet sets the attribute from
  a copy of the choice in the browser's storage, so the page never shows the
  wrong colours first.
- A button at the top of the side bar, next to the search field, changes it:
  as Windows, light, dark. (The strip above it has no room left for a button
  at the smallest size of the window.)
- The app's window is told the choice by the page. Its frame, its three
  buttons and its splash screen follow it, and the app remembers it for its
  next start.

**Appearance tab** (a fifth tab of Settings)
- Theme.
- Text size: small, normal, large, larger. It scales the whole page.
- Less motion: as Windows, always.
- Later phases add their choices here: the speaker colours of the waveform
  (phase 3), glass and "shrink the window when a recording starts" (phase 4).
- These choices are saved at once, without a Save button: they are seen at
  once and nothing is lost by them.

**Menus: the base**
- One module, `server/public/menu.js`: a menu at the pointer or at the element
  that has the keyboard, with `role="menu"`, arrow keys, Home, End, Escape,
  first letters, one level of sub-menus, shortcuts shown at the right, and an
  item that cannot be used shown grey with its reason.
- The browser's own menu is switched off on the whole page and in the app's
  window.
- A place gets its menu by registering a function for a CSS selector; the
  innermost match wins. Phase 1 registers: text fields (cut, copy, paste,
  select all), marked text (copy, search the meetings for it), and everything
  else (theme, Appearance, Settings, Updates).

## Phase 2: the meeting page (1.11)

- Three areas in the main part: the **waveform** at the top of the centre, the
  **analysis and details** under it, the **text panel** at the right. The list
  of meetings stays where it is.
- The dividers are dragged, or moved with the arrow keys
  (`role="separator"`); a double click sets a divider back. The sizes are part
  of `config.appearance.layout`. The text panel can be folded away.
- In a window narrower than the two panels need, the text panel goes under
  the waveform. The smallest size of the app's window (840 x 560) stays.
- The waveform no longer sticks to the top of a scrolling page: it has its own
  panel and takes the height it is given, with higher speaker lanes.
- **Text panel:** tabs Final, Transcribed, Captions. Checking, correcting,
  highlights and names work in Final. Transcribed and Captions are for reading
  and for playing a line.
- **Analysis:** talk time for each speaker, a strip of who spoke when,
  highlights by kind, lines checked, two voices at once, silence. All of it
  counted from what is stored; nothing is sent anywhere.
- **Details:** date, length, devices, the Whisper settings of the last run,
  warnings, the minutes.
- **Hub:** `GET /api/meetings/:id/text?version=final|transcribed|captions`.
- **MCP:** `get_transcript` takes `version` (`final` is the default and is
  what it gives today); `list_meetings` and `search_transcripts` say which of
  the three a meeting has. A missing text is answered in words, not as an
  error. Drafts of minutes are made from the final text.

## Phase 3: menus everywhere (1.12)

Rules for every menu: each item is also reached with a button or a key; the
key is shown at the right; an item that cannot be used is grey and says why;
items that remove something come last, after a line; the Menu key and
Shift+F10 open the same menu at the element that has the keyboard.

| Where | Items |
|---|---|
| Waveform, an empty place | Play from here · Zoom in, Zoom out, Show everything · Select the line here, Select from the start to here, Select from here to the end · Speed · Skip silence |
| Waveform, on a selection | Play the selection, Play it in a loop · Zoom to it · Cut it away (trim) · Copy its text · Mark its lines · Export it as audio · Clear the selection |
| Waveform, on a cut | Play through it · Bring this part back · Bring everything back |
| Waveform, on a speaker's lane | Play this line, Play it in a loop · Hear only this speaker, Skip this speaker · Name the speaker · Select all lines of this speaker · Show the line in the text |
| Overview strip | Zoom here · Show everything |
| A line of text | Play, Play in a loop · Copy, Copy with time and name · Check or correct · Mark as action item, decision, question, note · Change the speaker · Cut away or bring back · Show on the waveform · Export its audio |
| A speaker's name | Rename · Confirm or refuse a suggested name · Join with another speaker · Hear only, Skip · Listen to a sample |
| A meeting in the list | Open · Rename · Export (Markdown, text, SRT, JSON, audio) · Transcribe again · Delete (to the trash) |
| People | Rename · Listen · Join with another person · Delete the person and the voiceprint |
| Actions | Mark as done or open · Open the meeting at this line · Copy |
| Minutes | Copy · Approve · Discard the draft |
| Mini window | Stop the recording · Mark this moment · Show the whole window · Stay on top · Open the meeting |

- The speaker colours of the waveform get a second set that is safe for
  colour-blind readers (Appearance).

## Phase 4: the mini window (1.13)

- **First a trial build:** a transparent page over Windows' acrylic blur
  (`DesktopAcrylicController`, which Microsoft documents for Windows 10 from
  version 1809) on the owner's Windows 10 PC. If the page cannot be made
  transparent there, the strip gets a solid surface in the theme's colour and
  the plan goes on without glass.
- **When:** a recording starts and the window is open. The window becomes a
  strip without a frame that stays on top and is dragged by its surface; it
  remembers its place for each screen layout. When the recording ends, or with
  the strip's button, the whole window comes back on that meeting. A choice in
  Appearance switches the shrinking off. A window that was hidden stays hidden.
- **What it shows:** the word "nottee" upright at the left edge; the live
  waveform of both tracks; the time recorded; the title; a warning as soon as
  a source is missing, silent or lost (never record silently holds here too);
  Stop, Mark this moment, and Show the whole window.
- **Live waveform:** the recorder already keeps the levels of each track in
  memory. The engine hands out the newest of them with its status; nothing is
  added to the capture loop.
- **Mark this moment:** a highlight at the current second, by the button or a
  key that works in every program (the owner chooses the key; none is set
  until then).
- With a contrast theme, with "transparency effects" off in Windows and on
  battery saver the surface is solid. In a browser there is no mini window;
  the recording bar stays.

## Phase 5: what else belongs in 2.0

**Additions**
- **Find in this meeting:** hits shown in all three tabs and on the waveform.
- **Import a sound file** as a meeting, to transcribe a call nottee did not
  record. The file is copied; the original is not touched.
- **Undo** for names and corrected lines, as trimming has.
- **Several meetings at once** in the list: export or delete together.

**Must be right before the number 2.0**
- Transcripts without the name-list fault (found on the real meeting of
  28 December 2026; fixed in 1.9.3).
- "Transcribe again" on the meeting of 23 December 2026 (88 minutes), which
  ends with exit code 3221226505.
- The real-call checks of "Not yet verified" in `CLAUDE.md`: the real
  microphone with echo removal, a headset plugged in during a call, Firefox.
- A signed installer. It needs a certificate the owner buys.
- Guide, website, README and screenshots say what 2.0 does; the screenshots
  show simulated meetings.

**Not in 2.0**
- Recording only the browser's sound (needs a native helper).
- A live Whisper transcript during the call.
- Training on the owner's checked lines (v3).

## Phase 6: one recording, several meetings (1.15)

The last phase of 2.0. The owner asked for it on 28 December 2026.
The meeting of 23 December 2026 is an example: the owner left after 70 minutes
and joined again 7 minutes later, and it is one recording of 88 minutes.

**Why it is needed.** When a Meet link is joined again within 10 minutes, the
extension continues the same meeting (`RESUME_WINDOW_MS` in
`extension/src/background.js`). That is right after a lost connection and
wrong when the next meeting uses the same link. Nobody can tell the two apart
at that moment, so nottee keeps joining them and lets the owner split them
afterwards. After more than 10 minutes a new meeting begins, also on the same
day. Staying in the call between two meetings gives one recording too.

**In the window**
- Menu of the waveform, on a selection: "Make this part a meeting of its own".
  On an empty place: "Split the meeting here". Both are buttons too.
- A panel lists the parts that come out of it (before, the selection, after),
  each with its name, start, length and first words, and a tick for "keep as a
  meeting". Nothing happens before "Split".
- nottee offers the places by itself: where the meeting was left and joined
  again, and where both tracks were quiet for 3 minutes or more. It only
  offers; it never splits without the owner.

**What happens**
1. The engine cuts both tracks into new files, without loss, in a process of
   its own, together with the waveform data of each part.
2. Each part becomes a meeting with its own id, start and end. Captions,
   transcript, checks, highlights, cuts, speakers and their names go with the
   part they lie in, with their times moved. Nothing has to be transcribed
   again. A line across the border goes to the part that holds most of it.
3. Minutes and their draft stay with none of the parts silently: the panel
   asks which part gets them.
4. Only when every part is complete on disk does the original move to the
   trash, whole. Splitting is undone by taking it back from there.

**As built** (28 December 2026)
- A push for a meeting that was split changes nothing that is there. A line
  that came late goes to the part it was said in. Lines from after the
  recording, or a call that is joined again within an hour, become a new
  meeting that is recorded.
- Voice samples follow their part, and follow back when the recording is put
  together again. A sample from a part that was not kept stays with the old
  meeting, as after deleting a meeting.
- `recording.json` holds when a call was joined again, also for the meetings
  recorded before, so those places are offered for them too. (The plan said
  that these times are lost; they were not.) Joining again is offered when at
  least a minute without sound lies before it: a restart of the engine is not
  a place to split.
- A place that is offered makes two borders, and the silence between them is
  a part that is not ticked.
- "Put the recording back together" on a part is the way back. The plan had
  only the trash folder.
- A split that was cut off is taken back at the next start of nottee.
- The owner asked during this phase to store, join and split sound better
  without losing quality. Measured: a made-up track of 90 minutes in two
  pieces is joined with 12 MB of extra memory. The 88-minute meeting, a copy,
  split into three parts: 18 seconds, every sample the same, 2% smaller.
  Compressed: 12 seconds, the same size, and the decoded sound differs only in
  the first moment of a part (at most 31 of 32,768). FLAC's strongest setting
  saves only 1.5 to 2%, so it is used for splitting and not when a recording
  ends, where it would make the owner wait.
- A part without voice samples (they are taken in the longest lines of the whole
  meeting) can be named, but teaches nottee nothing about that voice.

**Tests:** a meeting that was left and joined again; a selection in the
middle; a line across the border; a push after the split; a stop in the middle
of the split (the original must be whole); the original brought back.

## Rules that stay

Everything under "Rules that must hold" in `CLAUDE.md` holds. The ones this
work comes close to:
- The page loads nothing from another site, has no framework and no build
  step, and everything from a meeting goes in with `textContent`.
- The app is a shell: the mini window is the same page in a small window, not
  a second user interface in XAML.
- Listening aids, menus and layouts store nothing on a meeting. Only the
  existing writers (`reviewSegment()`, `setCuts()`, `setHighlight()`,
  `mutate()`) change one.
- Closing the window hides it; only "Quit" in the tray menu ends nottee. The
  tray icon keeps showing a recording.

## Progress

| Phase | State |
|---|---|
| 1 Themes, Appearance, menu base | built on 28 Dec 2026 as 1.10.0, not released. Tried in a browser on simulated meetings; in the app only that it starts in the chosen theme and keeps it. Not tried in the app: the frame's colours, a right click, Paste. |
| 2 Meeting page, three texts, MCP | built on 28 Dec 2026 as 1.11.0, not released. Tried in a browser on simulated meetings, from 840 x 560 to 1920 x 1040. Not tried: in the app's window, on a real meeting. The pictures of the website still show the old page; they are made again before 2.0. |
| 3 Menus everywhere | built on 28 Dec 2026 as 1.12.0, not released; the menu of the mini window comes with phase 4. Tried in a browser on simulated meetings (`test/e2e/menus.js`). Not tried: in the app's window, on a real meeting, exporting the audio from the list with a running engine. |
| 4 Mini window | built on 28 Dec 2026 as 1.13.0, not released. Tried with a test copy of the app and simulated sound: shrinking, marking, stopping, a missing microphone, a hub that dies, larger text, the light theme. **Glass:** the acrylic starts on the owner's Windows 10 and stays on while the strip is not the active window, and a transparent page runs over it; what it looks like was not seen, because a screen saver was on. The text keeps a contrast of at least 5 to 1 by calculation, whatever is behind. Not tried: a real call, dragging with a real mouse, the key pressed on a real keyboard, two screens, Windows 11. |
| 5 Additions and "must be right" | The four additions are built on 28 Dec 2026 as 1.14.0, not released. Tried in a browser and with the real engine on simulated meetings. Not tried: in the app's window, on real meetings, a real recording from a phone. The name-list fault is fixed in 1.9.3. The 88-minute meeting: transcribed on a copy on 28 Dec 2026 with the real models, to the end, in 14 minutes; the crash of 23 December did not come back in two such runs and its cause stays unknown. A second try and a log are in place since then. "Transcribe again" on the meeting itself is left to the owner. Still open: the real-call checks, the signed installer. |
| 6 One recording, several meetings | Built on 28 Dec 2026 as 1.15.0, not released. Tried in a browser with the real engine process on simulated meetings, and the sound on a copy of a real recording. Not tried: in the app's window, on a real meeting, a real call that goes on after a split. |
| Final checks | Done on 28 Dec 2026 for 1.15.0, fixed in 1.15.1: known weaknesses of the dependencies, security of the new code, documents against the code, consistency. The website has new pictures. To be repeated for what changes until 2.0.0. |
| 2.0.0 | Prepared on 28 Dec 2026, not pushed and not tagged: that needs the owner's word. Since 1.15.1 it has the new README and the echo fix of 1.15.2. Tried on a copy of the owner's three meetings, next to the code of 1.9.2: every download (Markdown, text, SRT, JSON) is the same to the byte, opening them changed no record, and the pages opened without an error. The installer was built, not run. **Open from "Must be right":** the checks on a real call, and the signed installer. |
