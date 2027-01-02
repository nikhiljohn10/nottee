# Changelog

What changed in each version of nottee. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the versions
follow [Semantic Versioning](https://semver.org). The details of each version,
with what was measured and verified, are under "As built" in
[docs/PLAN-v2.md](docs/PLAN-v2.md), from 1.10 on in
[docs/PLAN-2.0.md](docs/PLAN-2.0.md).

## Unreleased

## 2.2.0 - 2027-01-02

### Added
- **Connect an AI app with one click.** Settings, Connections, **AI apps** shows
  which of Claude, Claude Code, Codex, VS Code, Cursor and LM Studio are on this
  computer, each with a button that connects it to your transcripts. nottee asks
  first, and most of these apps ask once more themselves. For any other app the
  block to copy is under **Another app**.
- **Your microphone's track can be edited like the others.** In **Edit transcript**
  the sound of your microphone is shown above that of the computer. Give words from
  it to somebody who sat next to you, take words the others' track holds as your own
  (key 0), and add what is missing there, also with **Listen again**. A single line
  can be given away with **not me**. Your changes stay when you sort the voices or
  transcribe again. Words from your microphone are never used as a sample of
  somebody else's voice.
- A draft of minutes names the app that wrote it. It always said Claude before.
- **Every build has its own number.** Settings, Engine and updates shows it next to
  the version, so that two copies of the same version can be told apart. The log
  and the properties of the installer's file have it too. A test build is offered
  the published version with the same number as an update.

## 2.1.0 - 2027-01-01

### Added
- **"How many people spoke?"** under the speakers of a recording. Choose the
  number and press **Sort the voices again**: every line gets its speaker anew,
  in well under a minute for a recording of ten minutes. nottee does not
  transcribe again, and the words, your checks and your highlights stay. Names
  you gave in that meeting are cleared, and nottee asks before that.
- **Choose the model that writes your transcripts.** Settings, Engine and updates,
  **Choose models** shows what each model does, its size, its speed and the memory
  it needs. Whisper large-v2 and large-v3 (3.1 GB each) are downloaded only when
  you press the button; a download can be paused, and a model removed again.
  "Transcribe again" offers the models you have, for that meeting only.
- **Every model keeps its text.** Transcribing a meeting again with another model,
  or in the other way of writing (in English, as spoken), no longer replaces the
  text you have. Choose between them with **Text by**, above the text. Each has its
  own speakers, names and checks; the one you choose is searched, exported and
  shared. The same model again replaces its own text, and nottee says so before.
- Buttons for the extension in the stores of Chrome, Edge and Firefox, now that all
  three have it.
- **Edit transcript: move words to whoever said them.** The recording is shown
  zoomed in, with every word under its sound and one track for each speaker. Drag
  across words to select them, then up or down to another speaker, or press the
  speaker's number. Move as much as you like and press **Save** once: the lines
  are cut accordingly. It is under the waveform and in the right-click menus, and
  Undo takes all of it back.
- **Hear one speaker alone in "Edit transcript".** Click a name at the left: playing
  skips everything that is not on that track, also before you save. A click on the number
  next to it gives the selected words to that speaker.
- **Silence words.** In "Edit transcript", select words and press **Silence** (or
  Delete): they belong to nobody and leave the transcript, the search, every export,
  Google Drive and Claude. They stay in their place, faint and crossed out, and can be
  given back. **silence** next to a speaker does it for everything that speaker says.
- **Mute a part of the sound.** Select it on the waveform and press **Mute…**: it is
  silent when you play or export it, and the time stays. Its words leave the transcript
  too, unless you say no. The recording itself is not changed.
- **Remove echo.** A button on a recorded meeting makes a second copy of its sound for
  listening: without the echo of your loudspeakers in your own track, and with less of
  the rooms the others sit in. The recording is never changed. "Without echo" and
  "Original sound" are next to Play, an export has what you hear, and the copy can be
  deleted under Details. The transcript is always made from the original.
- **A second pass for what Whisper skipped.** Where somebody speaks and no words
  were written, nottee listens twice more. When both times say nearly the same, the
  words are added and marked "second pass"; otherwise they are only offered to you.
  On by default with an NVIDIA graphics card, off without one; Settings, Recording
  has the choice. On one podcast of 9 minutes in Malayalam it added 12 passages.
- **Add missing words in "Edit transcript".** Parts without words are framed; the
  button at the top, or G, goes from one to the next. Take a suggestion, press **Listen
  again**, or press A and type what is said. Lines you added are marked and stay when the
  meeting is transcribed again, unless the new text has words there itself.
- **Names and voices stay when a meeting is transcribed again.** The names you
  confirmed go to the speakers who talk at the same times in the new text, also when
  another model writes it. Somebody who has no match there is still recognised in later
  meetings. Meetings that lost their names this way get them back when you open them.
- **Your corrections teach nottee the voices.** Words or a line you give to a
  speaker becomes a sample of that voice, and leaves the samples of the speaker
  who had it. When the speaker has a name, later meetings are compared with it.
- **"Speaker not sure".** nottee marks short lines that could be somebody else's.
  **Listen to the next**, under the speakers, plays them one by one; answer
  **right** or **not them** on the line.

### Changed
- **Speakers are told apart better.** nottee now listens to every second of
  speech and finds people that the old way had put together. On two podcasts it
  found 3 of 3 people (before: 1) and 5 of 6 (before: 3); with the number given,
  6 of 6. It never finds fewer people than before.
- **Short lines go to the right person more often.** A line of up to 2.5 seconds
  is now also compared with the voices themselves, and a line is no longer cut in
  the wrong place when Whisper gives no times for its words. On two podcasts that
  the owner corrected by hand, words with the right person rose from 87% to 90%
  and from 86% to 92%.
- The download of the speech model goes on where it was after a pause or a lost
  connection. Before, it began again.
- A line you gave to another speaker stays theirs when the voices are sorted
  again or the meeting is transcribed again. If the new text has no line in that
  place, nottee says how many it could not find.
- The box that shows how far a transcription is no longer touches the buttons
  above it or, in a small window, the recording below it.

### Fixed
- A transcription no longer fails when the memory of the PC or of the graphics card runs
  out. It waits up to 3 minutes for memory, says so, and goes on where it stopped; if none
  comes back, the processor does the rest and the meeting says so.
- The panel with the text of a meeting reaches the top of the window, and the window's
  three buttons have its colour.
- The lists of choices open at their field again. With a larger text size in Windows
  they opened far to the right of it.
- Undoing several changes of names and lines one after the other could stop half-way.
- Splitting or deleting a meeting after listening to it no longer fails with
  "The recording is in use by another program": nottee kept the sound file open
  when you stopped listening half-way.

## 2.0.1 - 2026-12-28

### Added
- nottee knows the extension of Microsoft's Edge Add-ons store, so that it will
  connect with one click like the one from the Chrome Web Store. It is not in
  that store yet.

### Fixed
- **The recording engine can be set up on a PC without an NVIDIA graphics card.**
  Until now its setup stopped there, although nottee can transcribe on the
  processor. That is slower. NVIDIA's packages are then left out, which saves
  1.3 GB. A card that is added later is used after "Repair engine"; until then
  the processor goes on writing.
- When a PC has not enough free memory for the speech model, nottee says that in
  plain words. On the processor, loading it takes about 5 GB for a moment.

### Changed
- When another nottee of this PC already runs, the window says so and what to
  do, instead of only that nottee is not running.

## 2.0.0 - 2026-12-28

### In short
The first release since 1.9.2. It gives nottee a new window and holds every
change of the versions 1.9.3 to 1.15.2 below, which were not published. Your
meetings, settings and names stay as they are. The number says that the window
is new; nothing about your files has changed.

### Added
- **A new page for a meeting, in three parts:** the waveform, analysis and
  details below it, and the text at the right. You set the sizes.
- **Three texts of one meeting:** Final (with your corrections, names and trim),
  Transcribed (what Whisper wrote) and Captions (what Google Meet showed).
- **A small strip while nottee records** stays in front of other windows, with
  the sound of both sides, the time, every warning, Mark and Stop.
- **Mark this moment** with a button or a key of your choice. It becomes a
  highlight in the transcript.
- **Menus on the right mouse button** for the waveform, a line, a speaker, a
  meeting in the list and every other place.
- **Split a recording** when two meetings ended up in one, without losing sound
  quality, and put it back together if you change your mind.
- **Import a sound or video file** and have it transcribed like a meeting.
- **Find in a meeting** (Ctrl+F), **undo** for names and lines (Ctrl+Z), and
  **several meetings at once** in the list.
- **Light or dark, text size, less motion,** and colours for colour-blind
  readers, in Settings, Appearance.

### Fixed
- **Transcripts that lost text.** The list of names made Whisper leave out more
  than half of the talk in one real meeting. If your names list was filled in,
  use **Transcribe again** on meetings from 1.9.2 or earlier.
- **Other people's words in your lines,** and lost ends of your sentences, when
  you use loudspeakers. It can still happen now and then. "Transcribe again" helps older
  meetings here too.
- **Deleting a person** now also removes their voice samples from the meetings
  where they were named.
- A recording started with "Record now" goes on after nottee's background
  program died and was started again.

### Know before you update
- The new window was tried on simulated meetings, not on a real call. What was
  tested and what was not is in the
  [README](https://github.com/nikhiljohn10/nottee#what-has-been-tested-and-what-has-not).

## 1.15.2 - 2026-12-28

### Fixed
- **Other people's words in your lines, with loudspeakers.** When you answered
  right after somebody, their last words could stand at the beginning of your
  line, and the end of your sentence could be missing. A line is now cut where
  the echo ends, and a line that is nothing but echo is dropped more reliably. Meetings
  that already have a transcript get this with "Transcribe again".

### Changed
- The README has a logo, badges and pictures of the window, and begins with the
  installer. It and the website now say that the extension is in the Chrome Web
  Store.

## 1.15.1 - 2026-12-28

### Fixed
- **Deleting a person** now also removes their voice samples from the meetings
  where they were named. Until now nottee said that all voice data was deleted,
  but those samples stayed in the audio folders of the meetings.
- Splitting: "Put the recording back together" keeps captions that arrived
  after the split, and when it is cut off by a crash or a full disk it can be
  tried again. A push with many late captions no longer holds up nottee.
  Captions from before the recording began go to the first part. Notes of a
  split that cannot be read never lead to anything being moved or removed.

### Changed
- The privacy policy says more exactly what the extension reads and how long
  the browser keeps it, and how to delete everything. What the extension does
  has not changed.
- The website shows the present window and what is new since version 1.10.

## 1.15.0 - 2026-12-28

### Added
- **Split a recording into several meetings**, for two meetings that ended up
  in one recording (the same Meet link joined again within ten minutes, or a
  call that simply went on). Select a part of the waveform and choose "Make
  this part a meeting of its own", right-click a place and choose "Split the
  meeting here", or press "Split…". nottee offers the places where the call was
  left and joined again and where nobody spoke for 3 minutes. Each part gets
  its own sound, text, names, checks, highlights and trim; nothing is
  transcribed again. The whole recording moves to the trash folder, and "Put
  the recording back together" on a part brings it back.
- A call that goes on after its recording was split is recorded as a new
  meeting. The browser cannot bring the old one back.

### Changed
- **Sound is stored, joined and split without loss and with less work.** A
  recording in one piece is no longer encoded a second time when it ends. A
  call that was left and joined again is joined piece by piece, so a long one
  needs no more memory than a short one, and the result is read back and
  compared before the pieces are removed. A compressed recording is split by
  copying its sound data, so it is not compressed twice and does not grow.

### Fixed
- The word "false" stood next to "Import a file" when there was only one
  meeting.

## 1.14.0 - 2026-12-28

### Added
- **Find in this meeting** (Ctrl+F): the words are marked in the text, counted
  on each of the three tabs and shown on the waveform. Enter goes to the next
  one, Shift+Enter to the one before.
- **Import a sound file:** nottee makes a meeting of a recording from a phone,
  a recorder or another program and transcribes it. It takes sound and video
  files such as MP3, M4A, WAV, FLAC, MP4, MKV and WebM. Your file is only
  read. The link is above the list of meetings, or drop the file on the window.
- **Undo for names and lines:** a name, "not them", joining two speakers,
  moving a line and checking or correcting one can be undone with Ctrl+Z, the
  Undo button or the message that appears, in one row with the changes of the
  trim. It works until nottee is closed or the meeting is transcribed again.
- **Several meetings at once:** Ctrl+click or Shift+click in the list, or
  "Select several". Download their texts as one ZIP file, or delete them
  together (they move to the trash folder).

## 1.13.0 - 2026-12-28

### Added
- **A small strip while nottee records.** When a recording starts and nottee's
  window is open, the window becomes a strip that stays in front of other
  windows. It shows the sound of both tracks as it is recorded, the time, the
  title and every warning, with Mark, Stop and a button for the whole window.
  Drag it anywhere; it comes up there the next time. When the recording ends
  the whole window is back on that meeting. The strip has a surface of glass
  where Windows offers one. Settings, Appearance switches the shrinking off.
- **Mark this moment:** a button in the strip, in the recording box and in the
  tray menu, and a key of your choice that works in every program while nottee
  records (Settings, Appearance; none is set at first). The mark becomes a
  highlight on the line that was being said.

### Fixed
- A recording started with "Record now" goes on after nottee's background
  program died and was started again. Before, it stopped there and was still
  shown as recording for up to 10 minutes.

## 1.12.0 - 2026-12-28

### Added
- **A menu of its own on the right mouse button for every place.** On the
  waveform it depends on what is under the pointer: an empty place, the
  selection, a cut or a speaker's lane. The strip under the waveform, a line,
  a speaker, the tabs of the text, the minutes, the title, a meeting in the
  list, a person in People and a line on the Actions page have one too. An
  item that cannot be used is grey and says why.
- **From the list of meetings:** rename, download, export the audio, transcribe
  again and delete, without opening the meeting.
- **More to do with a selection:** play it in a loop (Shift+Space), copy its
  lines with time and name (Ctrl+C) and mark all its lines at once. Shift+Home
  and Shift+End select from the playhead to the start or the end; Ctrl+A
  selects everything while the waveform has the keyboard.
- **Colours for colour-blind readers** (Settings, Appearance): a second set for
  the waveform, the names and the marked lines, for the light and the dark
  theme.
- A draft of minutes can be copied.

### Changed
- While a menu is open the keys belong to it: Space chooses an item and no
  longer plays the meeting.

## 1.11.0 - 2026-12-28

### Added
- **A new page for a meeting, in three parts:** the recording, analysis and
  details under it, and the text in a panel at the right. Drag the lines
  between them, or move them with the arrow keys; a double click sets a line
  back. The text can be folded away. nottee keeps the sizes.
- **Three texts of one meeting, each in its own tab:** Final (with your
  corrections, names and trim), Transcribed (what Whisper wrote) and Captions
  (what Google Meet showed). A text that a meeting does not have says why.
- **Analysis:** how much each person spoke, who spoke when, highlights by kind,
  lines checked, two voices at once, silence. **Details:** devices, length and
  how the meeting was transcribed.
- Claude can ask for each of the three texts (`get_transcript` with
  `version`), and the list of meetings says which ones there are. Without a
  version Claude gets the final text, as before.

### Changed
- The theme button shows an icon: a sun, a moon, or a half disc for "as
  Windows".
- The waveform is as high as you make it. The play controls are right under it
  and the tools to trim come after them.

### Fixed
- When the process that transcribes crashed, nottee could in rare cases miss
  the reason and not try a second time.

## 1.10.0 - 2026-12-28

### Added
- **Light or dark is your choice.** A round button next to the search field
  changes between the theme of Windows, light and dark. The window's frame and
  its start screen follow.
- **An Appearance tab in Settings:** the theme, the size of the text (small to
  larger) and less motion. Each choice counts at once.
- **nottee's own menus on the right mouse button.** The browser's menu no
  longer shows anywhere in the window. A text field offers cut, copy, paste
  and select all; marked text can be copied or searched for in all meetings;
  every other place offers the theme and Settings. The Menu key and Shift+F10
  open the same menus. More places follow (see `docs/PLAN-2.0.md`).

## 1.9.3 - 2026-12-28

### Fixed
- **A transcript no longer loses half of the meeting to the name list.** nottee
  gave Whisper the names in People, in the captions and in Settings so that it
  would spell them your way. On a real meeting of 39 minutes Whisper then wrote
  the end of that list in place of what was said (43 lines of names only) and
  left out more than half of the talk. Whisper no longer gets the names.
  Instead, a name it writes almost like one of yours ("Arjoun" for "Arjun") is
  corrected afterwards, and the line above the transcript says which names
  were changed. A meeting transcribed with 1.9.2 or earlier gets its missing
  text back with **Transcribe again**.

### Changed
- In Settings, "Names and words Whisper should know" is now **Names to spell
  your way**: it corrects names and no longer teaches Whisper other words.

## 1.9.2 - 2026-12-28

### Added
- **nottee knows the extension from the Chrome Web Store.** The store gives it an
  id of its own; with this version it is connected with one click like the copy
  loaded by hand. The page in the store is not public yet.

## 1.9.1 - 2026-12-28

### Fixed
- **The notification for a new version** names the right button: **Update now**.
- **When the recording engine or a model is missing,** the message on the meeting
  names the button in Settings that installs it, and no longer a file to run.

## 1.9.0 - 2026-12-27

### Added
- **nottee updates itself with one click.** It looks for a new version when it
  starts, when you open its window and once a day, downloads it, checks it,
  and shows **Update now**. Nothing is installed without that click,
  and not while something is recorded or transcribed. This version itself
  still has to be installed by hand.
- **The recording engine follows an update.** When a new version needs newer
  packages or models, nottee downloads only those after the update. Until now
  nothing said that the engine was behind.
- **"Finish setting up nottee".** After the first install one card on the
  first page leads through what is left: the recording engine with its
  models, and connecting the browser.

- **A progress bar for everything that takes a while:** the setup of the
  engine, now with the models too (their bar used to stand still), the
  download of an update, backup and restore, and the export of audio. The
  bar is also in the side bar, on every page, and the tray icon names the
  percentage. Where nobody knows how far something is, the bar moves without
  a number.
- **`engine-setup.log`** in the log folder holds what the setup of the engine
  printed, with the graphics card, the driver and the packages.

- **A splash screen** with the large logo and nottee's own loading animation
  shows while nottee starts: the bars of a voice settle into written lines. It
  stands still when animations are switched off in Windows.
- **The extension for Firefox is on Mozilla's site.** nottee, the guide and the
  README link to it. The page appears once Mozilla has reviewed it.

### Changed
- **Settings has four tabs:** Recording, Connections, Files and backup, and
  Engine and updates. Texts are shorter, the steps for Google Drive and Claude
  open with a click, and a tab is marked when something in it needs you or is
  not saved yet.
- **The logo and the menu stay on screen in a narrow window,** and so does the
  recording box. The window of the app cannot be made smaller than 840 x 560
  (more with larger text or a scaled screen), so the list of meetings always
  fits next to the page. The link "All meetings" above each page is gone.
- **The window has no separate title bar any more.** The page reaches the top,
  and the minimize, maximize and close buttons are on the line of the logo and
  the menu. Drag the window by any empty place on that line. The buttons and
  the border have the colours of the page, light or dark as Windows is set.
- **The scroll bars** are slim, rounded and in nottee's colours, and are no
  longer cut off at the edges of the window.
- **The tray icon's second try works reliably.** When Windows was not ready for
  it at a login, the timer that tries again could stop early.
- **One page for all settings.** The Setup page is gone. Microphone, sound
  test, browsers and the recording engine are in Settings, and the engine
  and the version of nottee each have a section with one button. Technical
  details went to the log file. The list of browsers on this computer and
  the steps for loading the extension are gone too: a button leads to the
  guide, another opens the folder.
- **nottee now asks GitHub for new versions unless you switch it off.** Until
  now that was off unless you ticked it. The setting "Tell me when a newer
  nottee is out" is replaced by three choices: download and offer to install
  (the default, also after this update), only tell me, or do not check.
  Nothing about you or your meetings is sent.

## 1.8.1 - 2026-12-27

### Changed
- The Firefox extension (1.4.2) has a new add-on id,
  `nottee-note-maker@nikz.in`. Mozilla does not give the old one out again
  after a submission under it was deleted. In Firefox, one-click connection
  needs this nottee and this extension together. Chrome and Edge are not
  affected.

## 1.8.0 - 2026-12-27

### Added
- **A browser is connected with one click.** After you add the extension,
  nottee asks "Connect Chrome to nottee?". Press **Connect** and it is done:
  no code to copy. Until then the browser hands over nothing, and after "Not
  now" it does not ask again by itself. It needs the installed nottee and
  extension 1.4.0 or newer. The pairing code stays for nottee started from its source
  folder.

### Changed
- The extension (1.4.0) has a new permission: talking to a program on this
  computer. It uses it for nottee's connector only.
- In Chrome and Edge the extension now has a fixed id, so the browser takes
  it for a new extension. Before you load it, let meetings that wait in the
  old one be handed over; then connect once.
- The Firefox extension needs Firefox 142 or newer; before it was 140. This
  clears the one warning Mozilla's check gave when the extension was uploaded.
- Firefox now names all the data the extension hands to nottee when you add
  it (extension 1.4.1): website content, personal communications (what is
  said in the call) and names. Before, it named website content only. What
  the extension reads and where it goes has not changed.

### Security
- nottee closes its folder in your Windows profile (`%LOCALAPPDATA%\nottee`)
  to every account but yours, Windows and the administrators. It holds
  nottee's key, the keys of your browsers and logs with meeting titles. On a
  PC where another program had opened the profile to accounts of its own,
  those could read them. Where that was so, nottee makes new keys at its
  first start, and you connect your browsers once more.

## 1.7.0 - 2026-12-27

### Added
- **Minutes, kept with the meeting.** Every meeting has a "Minutes" part.
  Write them yourself, or ask Claude for a draft: Claude hands it to nottee
  through the MCP server, and the meeting says "Draft minutes to check". A
  draft is only seen in nottee. When you approve it, with your changes, it
  is written at the top of the Markdown copy, and so goes to Drive and the
  mirror folder if you use them. Claude cannot approve minutes, and cannot
  replace a draft you edited: you discard that one first.
- **Actions, a page for all meetings.** The lines you marked as an action
  item, question, decision or highlight, from every recorded meeting on one
  list. Action items and questions can be ticked off; the tick is kept when
  the meeting is transcribed again, and the Markdown copy says "done".
- **Export audio.** The trim toolbar saves the meeting without its cuts, or
  only the selection, as a new MP3 or FLAC file, with both tracks or only
  the one you chose to hear. The recording is not changed.
- **Tell me when a newer nottee is out.** A switch in Settings, off by
  default. When it is on, nottee asks GitHub once a day for the newest
  version number and shows a link. Nothing is downloaded or installed.
- **Claude can list your marks and hand in minutes.** Two new tools in the
  MCP server: `list_highlights` and `save_minutes_draft`.

### Fixed
- A page that could not be drawn when nottee opened no longer keeps the
  window from getting live updates.

### Security
- `npm start` while the port is taken gave the hub's key to whatever program
  answered there. It now asks for the same proof as the Windows app, and
  opens nothing when the program is not your nottee.

## 1.6.1 - 2026-12-25

### Added
- **Lines with two voices are marked.** When two of the other people talk at
  once, the line says "two voices" and the waveform shows a dark bar under
  the others' track at that moment. Such a line may mix the two or miss one
  of them, so it is worth checking by ear. nottee only marks these lines; it
  does not separate the voices. A new transcription finds them by itself. A
  meeting transcribed with an earlier version gets its marks the first time
  it is opened, which takes some seconds per hour of recording and needs the
  recording engine to be running and the audio to be still there.

## 1.6.0 - 2026-12-25

### Added
- **Playback speed.** A recorded meeting plays at 0.5× to 2×. J makes it
  slower, L faster, K pauses (pressed again: back to normal speed). The
  speed chosen last is used again.
- **Skip silence.** A switch under the waveform: while playing, every
  stretch where nobody speaks for 2 seconds or longer is passed over.
  Nothing is trimmed by it.
- **Speaker lanes.** Under the two tracks, one thin lane per person shows
  when they speak. Each person has a chip with their talking time: the name
  plays that person alone, **skip** passes over what they say, **select**
  selects everything they said, to trim it or to keep only it. Voices that
  overlap cannot be separated: people who talk at the same time are heard,
  and selected, together.
- **Trim from the transcript.** The ▭ next to a line selects that line on
  the waveform; Shift-click selects every line up to there, Ctrl-click adds
  or removes a line. Delete trims what is selected. A trimmed line has a
  **bring back** link. Clicking a line in a speaker's lane selects it too.
- **Snapping and nudging.** An edge you drag lands on the start or end of a
  line, on the edge of a cut or on the playhead when one is near (S switches
  this off and on, Alt drags freely). The comma and full stop keys move the
  edge touched last by 0.1 second, with Shift by 1 second.
- **Highlights.** The ☆ next to a line, or H while listening, marks it as a
  highlight, a decision, an action item or a question, with a note. The
  highlights are listed above the transcript, flagged on the waveform, and
  written at the top of the Markdown copy, so they also reach Drive and
  Claude. They are kept when a meeting is transcribed again.
- **Check line by line.** One button plays the next line that is not checked
  yet in a loop; W, M or E judges it and the next one starts. X leaves a
  line for later, Esc stops.
- The keys of the reader are listed under "Keyboard and mouse" below the
  waveform.

## 1.5.3 - 2026-12-25

### Added
- CI also builds the Windows app, runs Mozilla's add-on linter on the
  Firefox copy and checks the workflow files; CodeQL code scanning; a weekly
  check of the pinned Python packages; Dependabot for the workflow actions.
- A release workflow: a version tag builds the installer and the extension
  packages into a draft release with checksums and a build attestation.
- A website with a guide in `docs/`, for GitHub Pages at
  <https://nottee.nikz.in/>, and the screenshot
  for the store listing.

### Security
- `npm start` opens the browser without going through `cmd.exe`, and only on
  the hub's own address. Reported by CodeQL; no way to misuse the old code
  was found, because an address that is not a plain port number never got
  that far.

## 1.5.2 - 2026-12-25

### Fixed
- The engine setup said "Setup finished" when a model download had failed.
  It now stops with a message that says the models are missing; the
  packages stay installed and the setup can be continued.

## 1.5.1 - 2026-12-25

### Fixed
- The installer showed "Not everything you ticked was installed" with an
  empty list after an install in which nothing had gone wrong.

### Added
- Licence file, contribution guide, security policy, this changelog, editor
  settings, a pull request template and a CI workflow.
- Lint settings: ESLint for the JavaScript (`npm run lint`), Ruff for the Python.
- The installer installs the licence file, and its build makes the extension
  copies from `extension/src` first.

### Changed
- The Python is formatted by Ruff.
- Documents corrected where they disagreed with the code.

### Removed
- Code nothing used: two engine routes, one hub route (`GET /api/pair`), one
  extension message, a settings key, and unused variables and parameters.

## 1.5.0 - 2026-12-25

### Added
- The browser extension (1.3.0) is paired with the hub through a code from the
  Setup page. The hub takes meetings only from a paired extension, and the
  extension hands captions only to a hub that proved it holds the key.

## 1.4.0 - 2026-12-25

### Security
- Every hub route needs the hub's key; a browser is let in through a one-time
  address.
- An install made with administrator rights keeps no folder that other
  accounts can write to; the engine's environment is per user.
- Every Python package is pinned by checksum.

## 1.3.7 - 2026-12-25

### Added
- The installer's page "Programs nottee needs", and `dependencies.json`, the
  public list of everything nottee downloads.

### Changed
- The installer no longer carries its own Node.js.

## 1.3.6 - 2026-12-24

### Security
- Security audit before the first publication, and its fixes
  (docs/SECURITY-2026-12-24.md).

## 1.3.5 - 2026-12-24

### Fixed
- A recording device that comes back under a new name is found again.

## 1.3.4 - 2026-12-24

### Added
- A recording follows a change of the default output device.

## 1.3.3 - 2026-12-24

### Added
- The engine setup can be paused and continued, with a progress bar and
  download speed.

### Fixed
- The echo delay is followed through the meeting instead of measured once.
- A late chunk of audio no longer puts silence into a track.

## 1.3.1 - 2026-12-24

### Fixed
- The remaining findings of the code review (docs/REVIEW-2026-12-24.md).

## 1.3.0 - 2026-12-24

### Added
- Backup and restore, started by hand from Settings.
- The installer asks whether to install for one user or for all users, and
  updates an earlier install where it is.

## 1.2.1 - 2026-12-24

### Fixed
- The serious findings of the code review.

## 1.2.0 - 2026-12-24

### Added
- The installer.
- Engine setup from the window.
- The extension prepared for the browser stores.

### Removed
- The captions-only mode and its switch (made as version 1.1.0, first
  committed with 1.2.0): nottee always records.

## 1.0.0 - 2026-12-20 to 2026-12-23

### Added
- Caption capture from Google Meet through the browser extension, the local
  hub, the web GUI, optional Google Drive upload and the MCP server.
- The recording side: two-track recording, Whisper transcript in English,
  echo removal, speaker groups and voiceprints, trimming, checking lines by ear.
- The Windows app with the tray icon.
