# nottee v2 plan: local recording, Whisper, and speaker recognition

Written 20 December 2026. Status: **all six phases are built and tested on
simulated meetings on the target PC. None of the phases' pass checks has been
met yet, because each of them needs real meetings.** See "As built" for what
exists, what was verified and how, and where the build differs from this plan.

v1 reads Google Meet's live captions. v2 adds a local audio pipeline so nottee
no longer depends on captions for the text or on Meet for knowing who spoke.

## Goals

1. Record **both sides** of every meeting: your microphone and what your
   computer plays. (Anarlog on this machine recorded only the device output.)
2. Transcribe locally with **Whisper medium, multilingual**.
3. **Recognise speakers.** You label people on the recorded waveform after
   listening to them; later meetings are labelled automatically, and every
   confirmation or correction improves the next result.

Target machine: Windows 10, GeForce GTX 1080 Ti (11 GB), 64 GB RAM.

## Not in this iteration

- AI summaries or action items (ask Claude through the existing MCP server).
- Live Whisper transcription during the call. Captions stay the live view.
- Recording on macOS or Linux.
- A bot that joins the call.

## Decisions

| # | Decision | Why |
| --- | --- | --- |
| D1 | A new local **engine** (Python) next to the existing Node hub | Audio capture, Whisper and speaker models all have mature Python packages; none exist for Node without native builds |
| D2 | Record microphone and system output as **two separate tracks** | Your track is you, with certainty. Only the system track needs splitting into speakers |
| D3 | Whisper through **faster-whisper** (CTranslate2) on the GPU, `int8` or `float32` | This GPU generation has no usable float16. Both alternatives are supported |
| D4 | Speaker splitting and voiceprints on the **CPU with ONNX models** (sherpa-onnx), no PyTorch | PyTorch 2.14 is the last release with wheels this GPU can use. ONNX on CPU avoids that dead end and is fast enough |
| D5 | **Pin everything**: Python 3.11, CUDA 12 runtime, cuDNN 9, exact package versions | NVIDIA's CUDA 13 and current PyTorch no longer support this GPU. An unpinned install will break |
| D6 | The extension stays and gains one job: tell the hub when a meeting starts and ends | It already detects join and leave reliably; the recorder follows that signal |
| D7 | Meet caption names become **suggestions** for speaker labels | The extension already knows who Meet says is talking at each moment |
| D8 | Never record silently with a dead source | The Anarlog failure mode: the microphone stream failed and the app carried on with silence |
| D9 | **Withdrawn on 24 December 2026** (see "Added on 24 December 2026: the captions-only mode removed"). Was: v1 (captions) and v2 (recording) stay **separate and switchable in one GUI** | The owner must be able to go back to captions at any time without losing anything. See "v1 and v2 side by side" |
| D10 | cuDNN is pinned to **9.10.2**, not the newest 9.x | NVIDIA removed support for GPUs older than the RTX 20 series in cuDNN 9.11.0. 9.10.2 is the last release that runs on a GTX 1080 Ti |

## Architecture

```
 Browser (Chrome / Brave / Firefox)
 ┌───────────────────────────┐
 │ Meet tab + nottee ext     │── captions, join/leave ──┐
 └───────────────────────────┘                          ▼
                                            ┌──────────────────────┐
 Microphone ──┐                             │ hub (Node, :4317)    │
              ├─▶ engine (Python, :4318) ◀─▶│ web GUI, API, store  │──▶ Drive / Claude (as v1)
 System out ──┘   recorder                  └──────────────────────┘
                  transcriber (GPU)
                  speakers (CPU)
```

- The **hub** remains the only thing the GUI and the extension talk to. It
  starts the engine, forwards commands, and owns all files.
- The **engine** listens on loopback only, accepts requests from the hub only,
  and is stateless apart from its model cache: every result is written into
  the data folder through the hub's formats.
- If the engine is missing or broken, v1 behaviour (captions) keeps working.

### v1 and v2 side by side

Withdrawn on 24 December 2026 (version 1.1.0): there is no switch. Kept as
the original plan.

Decided by the owner on 20 December 2026: both versions live under the same
GUI with a switch, and neither loses any function.

- All v2 code lives in `engine/` (Python) and in clearly separate hub and GUI
  modules. No v1 file changes its behaviour because v2 exists.
- A meeting keeps **both** transcripts when both exist: the caption `entries`
  (v1) are never rewritten or removed, and the Whisper `segments` (v2) are
  stored next to them.
- The GUI has one switch between "Captions (v1)" and "Recording (v2)". It
  decides what is shown, searched, exported, uploaded to Drive and returned by
  the MCP server. Switching is instant and changes no stored data.
- With the switch on v1, the engine is not started and nothing is recorded.
- This replaces the earlier wording in Phase 3 that exports "switch to" the
  Whisper transcript: they follow the switch instead.

No GUI work happens in Phase 1. The switch is built with the first phase that
has something to show (Phase 2).

### Engine modules

| Module | Job | Main library (to confirm in Phase 1) |
| --- | --- | --- |
| `recorder` | Capture default microphone and default output (WASAPI shared mode, loopback), resample to 16 kHz mono, write one FLAC per track, publish levels | PyAudioWPatch, soundfile |
| `transcriber` | Voice-activity detection, Whisper medium, word timestamps, per track | faster-whisper |
| `speakers` | Split the system track into speakers, compute voice embeddings, match against known people | sherpa-onnx |
| `people` | Voiceprint library: add, confirm, reject, merge, delete | numpy |
| `api` | Small loopback HTTP API for the hub | Python standard library |

### Data layout (additions)

```
data/
  audio/<meetingId>/mic.flac        your microphone, 16 kHz mono
  audio/<meetingId>/system.flac     everything the computer played
  audio/<meetingId>/peaks.json      downsampled waveform for the GUI
  people/people.json                id, name, colour, sample count, created
  people/<personId>.npz             that person's voice embeddings
  models/                           downloaded Whisper and speaker models
```

Meeting record (`data/meetings/<id>.json`), new fields. Existing fields and
the caption `entries` array do not change.

```jsonc
{
  "audio": { "mic": "mic.flac", "system": "system.flac", "durationMs": 0, "sampleRate": 16000 },
  "whisper": { "model": "medium", "language": "auto", "computeType": "int8_float32", "finishedAt": "" },
  "transcriptSource": "whisper",          // or "captions" when no audio was recorded
  "segments": [
    {
      "id": 0, "track": "system",         // "mic" or "system"
      "start": 12.4, "end": 19.8,         // seconds from the start of the recording
      "text": "…", "words": [],
      "cluster": 2,                       // speaker group within this meeting
      "personId": "p_ab12" ,              // null while unknown
      "confidence": 0.81,
      "labelSource": "auto"               // self | auto | caption | manual
    }
  ]
}
```

The Markdown export, search, the MCP server and the Drive upload read
`segments` when the v1 / v2 switch (D9) is on v2 and the meeting has them,
otherwise `entries`.

### How speaker recognition works

1. **Your track** is labelled with your name. No model involved.
2. **System track:** voice-activity detection, then speaker splitting into
   groups ("Speaker 1", "Speaker 2", …) for this meeting only.
3. Each group gets a **voice embedding** (a few hundred numbers describing the
   voice). It is compared with every person in the library.
   - Close match: labelled automatically, shown with its confidence.
   - Middling match: shown as "probably Alice?" for one-click confirmation.
   - No match: stays "Speaker N".
4. **Caption hint:** if the extension captured Meet's captions, the name Meet
   showed while a group was speaking is offered as a suggestion.
5. **Your input:** on the waveform you click a segment, listen, and name it.
   Naming one segment names its whole group. Confirming adds that group's
   embeddings to the person; rejecting a wrong guess is remembered too.
6. **Getting better** means the library holds more and more varied samples of
   each voice (different days, microphones, connections). No model is
   retrained. Thresholds start strict and are relaxed only as confirmations
   show the matches are right.

## Phases

Each phase ends with something you can run and a check that decides whether to
continue.

### Phase 1: pre-flight on the target PC

Built on 20 December 2026. Files: `engine/setup.cmd`, `engine/preflight.cmd`,
`engine/preflight.py`, `engine/requirements.txt`,
`engine/requirements-gpu.txt`. How to run it: "Run the pre-flight" in
`README.md`.

- `setup.cmd` creates the Python 3.11 environment in `engine/.venv` and
  installs the pinned packages. It stops if Python 3.11 or the NVIDIA driver
  is missing.
- `preflight.cmd` lists input and loopback devices; records 30 seconds from
  the default microphone and the default output at once; plays both tracks
  back and asks whether each was audible; warns about a silent track.
- It prints the compute types the GPU supports, loads Whisper medium with
  `int8` and then `float32`, transcribes the test recording, and reports speed
  against real time and GPU memory used.
- It runs the speaker embedding and speaker splitting models once on the CPU
  and reports their speed.
- Models go to `data/models/` and are downloaded only after the script has
  shown their size and the owner has agreed.
- Everything is written to `engine/preflight-report.md`.

Pinned versions (checked against PyPI and the vendors' documentation on
20 December 2026):

| Package | Version | Note |
| --- | --- | --- |
| faster-whisper | 1.2.1 | |
| ctranslate2 | 4.9.4 | Needs CUDA 12 and cuDNN 9 |
| nvidia-cublas-cu12 | 12.9.2.10 | Newest CUDA 12 cuBLAS that has a Windows wheel |
| nvidia-cudnn-cu12 | 9.10.2.21 | Last cuDNN that supports this GPU (D10) |
| sherpa-onnx | 2.0.4 | Speaker models on the CPU |
| PyAudioWPatch | 0.2.12.9 | WASAPI loopback capture |
| soundfile | 0.14.0 | WAV and FLAC |
| numpy | 2.4.6 | |

Models: Whisper medium (`Systran/faster-whisper-medium`, 1.53 GB), speaker
splitting (`sherpa-onnx-pyannote-segmentation-3-0`, 7 MB download), voice
embedding (`wespeaker_en_voxceleb_resnet34_LM`, 27 MB). The embedding model
was chosen because it is trained on VoxCeleb, which covers many accents and
languages; the alternative in the sherpa-onnx examples is trained on Mandarin.
Phase 5 should compare the two on real meetings.

Not known until the pre-flight runs: whether the ctranslate2 4.9.4 Windows
build still contains code for this GPU generation. Its documentation does not
say. If Whisper fails to load on the GPU with both compute types, try
`ctranslate2==4.8.5` before the fallbacks below.

**Pass:** both tracks audible and in sync; Whisper runs on the GPU faster than
real time; the text in your language is acceptable to you.
**If it fails:** capture failure is fixed before proceeding (it is the reason
for v2). GPU failure falls back to `float32`, then to whisper.cpp, then to CPU.

### Phase 2: recorder

- Engine `recorder` with start, stop, status and live levels.
- Extension sends meeting start and end to the hub; hub drives the recorder.
- Manual "Record" button in the GUI for calls outside Meet.
- Setup page: device pickers, live meters for both tracks, a test recording.
- Warnings: a track that is silent for the first 60 seconds, a device that
  disappears mid-meeting, low disk space.

**Pass:** ten real meetings recorded with both tracks present, no manual steps.

### Phase 3: Whisper transcript

- Transcription job queued when a meeting ends; progress shown in the GUI.
- Language: automatic per meeting, with an override in the GUI and a default
  in Settings.
- Segments merged from both tracks in time order; exports, search, MCP and
  Drive follow the v1 / v2 switch (D9) and keep working on captions.
- "Transcribe again" for a meeting (after changing language or model).
- **Loudspeaker echo** (moved here from Phase 6, because the owner uses
  loudspeakers): the microphone also records the others. Detect it by
  comparing the two tracks and drop the echoed parts from the microphone
  track before it is transcribed, so nobody's speech appears twice and the
  microphone track holds only the owner. The pre-flight report's offset
  between the tracks is the first measurement for this.

**Pass:** a one-hour meeting on loudspeakers is transcribed unattended; no
speech appears twice; the transcript reads better than the captions for the
same meeting.

### Phase 4: speakers on the waveform

- Speaker splitting on the system track; groups stored on segments.
- GUI: two-lane waveform (you / others), coloured by speaker, click to play
  from any point, keyboard shortcuts, name / rename / merge groups, move a
  single segment to another speaker.
- Transcript view and waveform stay in step (click a line, hear it).

**Pass:** labelling a one-hour meeting with four speakers takes under five
minutes.

### Phase 5: voiceprints and automatic recognition

- `people` library, matching, suggestions, caption-name hints.
- People page: everyone nottee knows, sample counts, listen to samples,
  rename, merge two people, delete a person and all their voice data.
- Confirm / reject loop feeding the library; per-person and global thresholds.

**Pass:** in meetings with people labelled at least twice before, most of
their speech is labelled correctly without input. Measure it; do not guess.

### Phase 6: hardening

- **Disk:** the retention setting with its four choices (see the answer to
  question 3), default "Keep all compressed". Show the space used.
- **Installer:** one script that sets up Python, packages and models.
- Per-application capture (only the browser's audio, not notification sounds).
- Tests: engine unit tests with recorded fixtures; an end-to-end run with fake
  audio devices.

## As built (20 December 2026)

The owner asked for all of v2 to be built in one go and allowed the setup, the
models and the GPU to be used on the target PC, with recording limited to the
computer's output (no microphone). This section records the result.

### Pre-flight result on the target PC

| Check | Result |
| --- | --- |
| GPU compute types (CTranslate2 4.9.4, GTX 1080 Ti, driver 581.57) | `float32`, `int8`, `int8_float32` |
| Whisper medium, `int8` (runs as `int8_float32`) | Loads in about 4 s; about 0.9 GB of GPU memory after loading, 2.7 GB at the peak |
| Whisper medium, `float32` | Works; 3.1 GB after loading, 4.9 GB at the peak; not faster. `int8` is the default |
| cuDNN 9.10.2.21 with CUDA 12.9 cuBLAS | Works on this card. The open question about ctranslate2 4.9.4 is settled: it supports it |
| Translate task (everything in English) | 10 to 17 times real time on 30-second clips. A real 30-second Malayalam sample came out as fluent English |
| Transcribe task on Malayalam ("as spoken") | Poor with medium: one run returned nothing, one returned unreadable characters, both slow. `keepOriginal` is therefore off by default |
| Speaker embedding on the CPU | About 90 times real time |
| Speaker splitting on the CPU | About 15 times real time |
| Loopback capture of the default output | Works, 48 kHz stereo, no gaps in 30 and 60 seconds |
| Microphone capture | Not run by the developer (not allowed). A microphone recording made by the owner's own pre-flight run was transcribed; the listening check is the owner's |

### What exists

| Phase | Built | Verified by |
| --- | --- | --- |
| 1 | `engine/setup.cmd` (also offers the model download), `preflight.cmd`, `preflight.py` | Run on the target PC, see above |
| 2 | `engine/nottee_engine/recorder.py`, `audio_io.py`; hub `server/v2.js`; Record now / Stop; Setup page with device pickers, live meters, test recording; warnings for silent, absent and lost sources and low disk | Engine unit tests with fake devices; hub tests; one real loopback recording through the hub |
| 3 | `transcriber.py`, `pipeline.py` (own process per job), `echo.py`; progress in the GUI; language and task in Settings and per meeting ("Transcribe again"); exports, search, MCP and Drive follow the switch | `npm test` with stand-in models; `npm run test:v2-real` with the real models |
| 4 | `speakers.py`; two-lane waveform, click to play, keyboard, name / remove name / merge groups, move one line; transcript and waveform in step | Hub tests for every action; GUI checked by hand in the browser on a simulated meeting |
| 5 | `people.py`; matching, suggestions, caption-name hints (D7), confirm / reject, per-person and global thresholds that adapt; People page with samples to listen to, rename, merge, delete | Engine unit tests; hub tests; `test:v2-real`: two voices named in one meeting were recognised in the next at 89 % and 92 % similarity |
| 6 | Echo removal (in Phase 3); retention setting with four choices, default "Keep all compressed"; storage shown; `setup.cmd` as the installer; engine unit tests and an end-to-end run with fake devices | Tests as above. Per-application capture is **not built** |

Measured on simulated meetings (Windows' built-in voices, a simulated room
for the echo):

- One-minute meeting: every sentence transcribed with all of its words, on
  the right track and once; the two remote voices separated; transcribed in
  about 15 seconds including loading Whisper.
- One-hour meeting (the one-minute meeting repeated 60 times, about 102 MB of
  FLAC for both tracks): transcribed in 9 minutes, 6.6 times real time, while
  other tests were running on the same PC; 1.4 GB of GPU memory above what
  was already in use. All 480 sentences were present on the right track, both
  remote voices kept one speaker each for the whole hour, and 1 of about 360
  echoed lines was left in the owner's track.
- That run also found and fixed a step in the echo-delay search that would
  have taken hours on a long meeting. It now takes under a second.

This is not the Phase 3 pass check: the hour was synthetic and was not
recorded in real time.

### Where the build differs from the plan above

1. **Who writes which files.** The plan says the hub owns all files. As
   built, the hub owns the meeting records and transcripts; the engine writes
   `data/audio/<id>/` (the audio, `peaks.json`, the speakers' voice samples
   `clusters.npz`, `result.json`) and `data/people/`. The hub reads
   `people.json` for names only. Reason: audio and embeddings are binary and
   are produced inside the engine; passing them through the hub would only
   copy them.
2. **Transcription runs in its own process**, started by the engine for each
   meeting. The GPU memory is free between meetings and a crash in a native
   library cannot stop the recorder. The cost is loading Whisper (about 4 s)
   per meeting.
3. **D6 needed no change to the extension.** It already tells the hub at once
   when a meeting starts and ends; the recorder follows the meeting's status.
4. **Labels live on the speaker group** (`meeting.clusters`) and are copied
   onto every segment (`personId`, `confidence`, `labelSource`) after each
   change, so segments have the planned shape and a label has one source.
   `labelSource` also takes the value `caption` when the owner accepted the
   name Meet showed.
5. **`transcriptSource`** is stored as planned, but what is shown, searched,
   exported and uploaded is decided by the v1 / v2 switch (D9).
6. **Echo removal** is a suppressor on spectra, followed by a filter on the
   transcript (a microphone line that repeats a system line at the same time
   is dropped). The plan described only the second idea.
7. **Compressed audio** is Opus in an Ogg file, written through libsndfile. No
   extra program is needed and the browser plays it.
8. **A source can be switched off on purpose** on the Setup page ("Do not
   record this"). That is shown as "off", not as a warning.
9. **The pre-flight gate.** Later phases were to wait for the pre-flight. The
   developer ran it (without the microphone) with the owner's permission
   instead of waiting for the owner's report.

### Added on 21 December 2026: captions in the reader, checking by ear, name hints

Asked for by the owner after the first build.

- **Meet's captions in the Recording reader.** A recorded meeting keeps its
  caption `entries` next to the Whisper `segments`. The reader now shows them
  together: under each transcript line the caption Meet showed at that moment,
  a view with the captions alone, and the text being said under the waveform
  during playback. `alignCaptions()` in `server/v2view.js` places each caption
  on the recording's clock and gives it to the one line on its own track
  ("You" captions to the microphone track, the others to the computer-sound
  track) that it overlaps most. A caption carries the time it appeared on
  screen, about a second after the words, so the placement is approximate.
- **Checking a line by ear.** For each line the owner can say which text is
  closer to what was said: Whisper's, Meet's, or a text they type (keys W, M
  and E on the line being played). The answer is stored on the segment as
  `review: { choice, text, whisper, captions, at }`, with `choice` one of
  `whisper`, `captions`, `edited`. Whisper's own `text` and the caption
  entries are not changed. The checked text is what the transcript, search,
  exports, Drive and MCP show. Transcribing again keeps the checks: a check
  moves to the new line at the same moment on the same track when the task
  (English or as spoken) is the same, and otherwise goes to
  `meeting.reviewArchive`.
- **Name hints for Whisper.** The names in People, the names Meet's captions
  showed, the owner's name and a free list in Settings are given to Whisper
  as `hotwords` (at most 400 characters). Measured on synthetic speech with
  eight Malayalam names: 4 of 8 spelled right without hints, 8 of 8 with
  them; hints for names that were never spoken added nothing to the text.
  Not measured on real voices. It can be switched off in Settings.
  **Withdrawn on 28 December 2026:** on a real meeting the hints cost more
  than half of the text. See "Changed on 28 December 2026" below.
- Verified by `npm test` (28 pass), `npm run test:v2-real`, and by hand in
  the browser on a simulated meeting. Not verified on a real meeting.

### Added on 22 December 2026: stuck transcriptions

The owner's first real recording (66 minutes, computer sound only) stayed at
"Transcribing the computer's sound 27%". The file times point to the cause:
the Captions / Recording switch was flipped to Captions about three minutes
into the transcription. That stopped the engine and with it the
transcription, but the hub kept the job in its list at its last percentage,
and for that reason did not start it again when Recording was switched back
on. The same recording, copied out of the data folder, went through Whisper
without stopping (66 minutes of audio in about 6 minutes).

What changed:

- **Switching to Captions during a transcription** now says so: the job is
  forgotten, the meeting notes that it was interrupted, and it starts again
  from the recording when Recording is switched back on.
- **A watchdog in the engine** (`Jobs._watch` in `api.py`). The transcription
  process sends a sign of life every 10 seconds. It is ended when it sends
  nothing for 3 minutes (`NOTTEE_JOB_SILENT_S`) or when its progress has not
  moved for 20 minutes (`NOTTEE_JOB_STALL_S`). The hub then starts it once
  more; a second failure leaves the meeting in the error state with the
  reason. The recording is never touched by any of this.
- **The hub** asks about each job separately, treats a job the engine no
  longer knows as lost (one more try), and gives up on an engine that does
  not answer for 2 minutes instead of showing a running job for ever.
- **The reader** shows "No progress for N minutes" after 2 minutes, has
  **Restart transcription** and **Stop** on a running transcription, and
  says so when the page has lost the hub, instead of a frozen percentage.
- Verified by three tests with a stand-in transcription that gets stuck
  (`hang.test` in the audio folder, stand-in mode only), `npm test` (31
  pass) and `npm run test:v2-real`. A real stuck Whisper run was not seen,
  so the watchdog has only been exercised by the stand-in.

Also seen in that meeting and not solved: the microphone track is missing
(`mic-absent`). Windows listed no recording device at all on this PC when
checked afterwards, so there was nothing for nottee to open.

### Added on 22 December 2026: speaker grouping on a real meeting

The first real recording (66 minutes, computer sound only, 9 people named by
Meet's captions, two of them doing most of the talking) came out of the
speaker splitter as 191 groups. On the simulated meetings it had found the
right number, so this only shows on real voices.

Measured on a copy of that recording, with Meet's caption names as the
reference (each caption counted from when it appeared until the next one
appeared). "Purity" is the share of speech in a group that belongs to the
group's main person; "coverage" is the share of a person's speech that sits
in that person's main group.

| Grouping | Groups | Groups with 30 s or more | Purity | Coverage |
| --- | --- | --- | --- | --- |
| Splitter alone, as built | 191 | 25 | 0.87 | 0.27 |
| With the regrouping step | 18 | 8 | 0.82 | 0.81 |

The reference itself is rough (captions lag and overlap), which is why even
191 groups reach only 0.87. The eight large groups after regrouping hold
1386, 904, 297, 168, 147, 95, 77 and 45 seconds; the captions give 1369,
879, 304, 123, 121, 81, 46, 30 and 24 seconds for the nine people.

What was added: `Speakers.regroup()` and `regroup_labels()` in
`engine/nottee_engine/speakers.py`. After the splitter, every turn of at
least 1 second gets a voice embedding; groups whose voices are at least 0.6
similar are joined; a leftover with less than 20 seconds of speech joins the
nearest large group when at least 0.35 similar; a turn too short for an
embedding goes with its neighbour in time. On this recording the two main
speakers ran together at 0.45, so 0.6 errs towards too many groups, which
can be merged by hand, rather than too few, which cannot be split. The step
took about half a minute for the 66 minutes.

Limits: the values come from one meeting. They were not checked on a second
real meeting, on a meeting with two similar voices, or on the microphone
track.

Found on the way: the end time Meet gives a caption cannot be trusted (some
captions "ended" half an hour after they began). `captionSpans()` in
`server/v2view.js` now ends a caption when the next one starts, and no later
than its words could take to say. This affects where captions are placed in
the reader and which caption name is offered for a speaker group.

### Added on 30 December 2026: telling voices apart that sound alike

Two podcasts recorded with nottee came out with too few speakers: 1 instead of
3 (English, 5 minutes) and 3 instead of 6 (Malayalam, 10 minutes). The regrouping
of 22 December only joins groups and never cuts one, and the splitter had already
put different people into one group.

What was added: `voices.py` makes one voice embedding for every second of speech
(3 second windows, never across two turns) and groups them by spectral
clustering. A turn is cut where the voice changes. With the number of people
given, that alone decides. Without it, the number is guessed from the largest
step between the eigenvalues, groups at least 0.80 alike are joined, and the
result is used only when it finds more people than the regrouping did.

Measured on moments of both podcasts that the owner listened to. "Right" is the
share of the checked seconds in the right voice, every voice counting the same.

| Grouping | English, 3 people | Malayalam, 6 people |
| --- | --- | --- |
| 2.0.1 | 1 found, 33% | 3 found, 49% |
| New, by itself | 3 found, 99% | 5 found, 81% |
| New, number given | 98% | 98% |

Four voice models were compared with this grouping (WeSpeaker ResNet34 and
ResNet293, TitaNet large, CAM++). None was better in both, so ResNet34 stays.

Limits. The checked moments were proposed by the same model, and the owner listened
and called them 99% right, so they favour it. The values were chosen on these two
recordings, so the numbers are better than a new recording will give. How alike
the two halves of one voice are was measured on pieces of the podcasts: with less
than about a minute of speech one person can still be cut in two. Not tried on a
real call, nor on the two real meetings used before.

### Added on 30 December 2026: short lines

The owner corrected who speaks in the first 2 minutes of two more podcasts: 28 of
126 lines were moved. The voices were told apart well; the lines were not. In
the English one all 15 wrong lines were under 1.2 seconds, in the Malayalam one 9
of 13. Two causes: the turns are rough in quick talk, and in the Malayalam one 144
of 321 words had no length, because Whisper's word times are poor when it
translates, so lines were cut in the wrong place.

What was added: a line is not cut at a word without a length, nor for a piece
under 0.3 seconds; and `placing.py` compares each line of up to 2.5 seconds
with a profile of each voice, made from where nobody else speaks.

| Words with the right person | English (284 words) | Malayalam (321 words) |
| --- | --- | --- |
| 2.1.0 before this | 87% | 86% |
| Lines cut better | 87% | 87% |
| And compared with the voices | 90% | 92% |

12 of 68 and 5 of 48 lines are then still wrong, and 18 and 5 are marked as not
sure; 8 and 2 of the wrong ones are among the marked. Making the voice profiles
from the owner's corrections changed nothing. Limits: the values were chosen on
these lines, and a line the owner did not move is taken as right.

### Added on 31 December 2026: Whisper models compared, and a choice

Medium, large-v2 and large-v3 (Systran's copies for faster-whisper) ran with
nottee's own settings (translate, int8) on four podcasts, 26 minutes in all, on an
NVIDIA RTX 3070.

| | medium | large-v2 | large-v3 |
| --- | --- | --- | --- |
| Times faster than the recording | 19.5 | 14.6 | 14.1 |
| Graphics memory it added | 1.8 GB | 2.2 GB | 2.4 GB |
| Seconds of sound without text, all four | 256 | 228 | 187 |
| Words without a length, the two Malayalam ones | 25% and 44% | 18% and 34% | 17% and 29% |

Who said what did not differ clearly. In English the texts are about 90% alike, in
one Malayalam recording only half, so the owner judges pieces without knowing the
model; the result is open. Until then `medium` stays the standard and none is
called the best. Not measured: the GTX 1080 Ti, and a PC without NVIDIA.

The owner chooses in the Models window (`server/models.js`,
`server/public/models.js`). Large-v3-turbo is not offered: it was not made for
translating, which is what nottee does by default.

### Added on 31 December 2026: one text for each model

Until now a meeting had one transcript, and transcribing it with another model
threw the old one away. Now each model, and each way of writing (in English, as
spoken), keeps its own. `server/versions.js` holds the texts that are not shown as
files next to the sound; "Text by" above the text changes between them.

- They are files because a transcript is large: about 1 MB of JSON for ten minutes,
  written anew at every change of the record.
- The names given in a text go with it. The voice library holds the samples of the
  shown text only, so a wrong name in one text can still be taken back completely.
- A text that was marked as labelled starts its days until the sound may be deleted
  anew when it is shown again.
- A run that fails now also puts the voice samples back that belong to the text
  that is still there. Before, such a run could leave samples of another grouping.
- Verified with stand-in models (`test/v2.test.js`) and in a real browser on a
  made-up meeting (`test/e2e/versions.js`). Not tried on a real recording.

### Added on 23 December 2026: trimming in a waveform editor

The owner asked for a way to trim a recording: the wait at the start, the end,
and silence or small talk in between, with the waveform behaving like the one
in an audio editor, and without changing the recording.

- **What a trim is.** `meeting.cuts` holds the cut stretches as
  `{ start, end }` in seconds from the start of the recording. Nothing else is
  written: the audio files, the Whisper `segments`, the caption `entries` and
  the owner's checks stay as they are. Removing a cut brings everything back.
  `PUT /api/v2/meetings/:id/cuts` stores the whole list (`setCuts()` in
  `server/v2.js`); it is put in time order, kept inside the recording, and
  overlapping cuts are joined. Storing the same list again changes nothing.
- **What a trim does.** A line counts as trimmed away when more than half of
  it lies inside cuts. Such lines are left out of everything that goes through
  `store.effective()`: the Markdown copy, search, the downloads, the Drive
  copy and the MCP server. The reader still gets them, marked, and shows them
  struck through with a button to hide them. Playback skips the cuts, except
  a cut that playback is started inside of, which is played so that it can be
  checked by ear. Captions mode reads the captions and is not affected.
- **The editor.** The waveform has a time ruler, zoom from the whole meeting
  down to 4 seconds (buttons, plus and minus, Ctrl with the mouse wheel), an
  overview strip of the whole meeting that shows the cuts and moves the view,
  a selection made by dragging or with the I and O keys, and buttons to cut
  the selection, keep only the selection, restore, and mark silences. The
  edges of a cut and of the selection can be dragged. Changes are a draft with
  undo and redo and are stored by "Save trim"; an unsaved draft survives
  leaving and reopening the meeting, and the browser warns before the page is
  closed with one.
- **Silences.** "Cut silences" marks stretches where both tracks stay below
  4% of their own loud level (the 95th percentile of the waveform) for at
  least the chosen time, leaving half a second on each side. The 4% is a first
  guess: it was tried only on the simulated meeting.
- **Not done.** A trim does not make Whisper skip the cut parts (the whole
  recording is still transcribed, which is what lets a cut be restored at
  once), it does not produce a trimmed audio file, and speaker times and
  voiceprint samples still count speech inside cuts.
- **Checked.** A hub test stores, repeats, rejects and removes cuts and checks
  that the audio files are byte for byte the same, that segments and captions
  are unchanged and that the cut line leaves the export. By hand in the
  browser on the simulated meeting: selecting, cutting, dragging a cut's edge,
  restoring, undo and redo, saving with Ctrl+S, the draft surviving
  navigation, discarding, zoom with the overview strip, and playback jumping
  over a cut. Not checked: a recording longer than 21 seconds in the browser,
  Firefox, a touch screen.

### Added on 23 December 2026: a crashed transcription, the loop button, the sticky waveform

**The crash.** The owner's third real meeting (88 minutes, both tracks) ended
with "The transcription process ended unexpectedly (exit code 3221226505)".
That number is 0xC0000409, which Windows gives when native code ends a
process at once; nothing was logged, so the step is not known. What the files
show: the owner left the call after 70 minutes and rejoined 7 minutes later.
The first 70 minutes were transcribed while the rest was being recorded, and
that run worked. The run over the whole recording, started when the meeting
ended, is the one that crashed. The same job on a copy of the audio, with the
real models and the owner's People library, ran to the end (647 lines over all
88 minutes), so the crash did not repeat and its cause is not known.

What changed because of it:

- The process's error output is written to `transcribe.log` in the meeting's
  audio folder (replaced on every run), and Python's fault handler is on.
- A process that dies without reporting an error is reported as crashed, with
  the step, the percentage, the exit code and its last lines of output. The
  old message blamed a GPU library without evidence.
- The hub gives a crashed run one more try, as it does for a stuck one.
- Stand-in mode has `crash.test` (like `hang.test`), and a hub test covers
  one crash (second try works) and two crashes (stops with the reason).

**The reader.** Every line has a button that plays only that line in a loop
(`playLoop()` in `server/public/v2.js`); moving the playhead ends the loop.
Space plays and pauses from anywhere on the page except in a text field,
also when a button has the focus. The waveform with the play controls is
`position: sticky` at the top of the scrolling page; the trim tools above it
and the notes below it scroll away. Checked by hand on the simulated meeting.

### Added on 23 December 2026: the Windows app

The owner asked for nottee as a Windows app that keeps recording meetings
with no window open, with the extension left as it is.

What was decided and why:

- **A per-user app with a tray icon, not a Windows service.** A service runs
  outside the user's session and cannot reach the microphone or the sound
  output that nottee records.
- **WinUI 3 (C#) as a shell around the existing hub and GUI.** The window
  hosts the web GUI in WebView2. Rewriting the GUI in XAML would redo the
  largest part of v2 for appearance only, and the hub is needed either way.
- **Windows App SDK 1.8.260921001**, carried inside the app, with .NET 10
  also carried inside. Version 2.x was not checked on Windows 10. The tray
  icon uses H.NotifyIcon.WinUI 2.4.1 because WinUI 3 has none of its own.
- **No Visual Studio and no Windows SDK are needed**: `dotnet publish` with
  the .NET 10 SDK builds it. Checked on this PC.
- **The hub leaves when the app closes its input** (`--managed`). This covers
  Quit and an app that dies, and closes a running recording properly.

How it was verified (23 December 2026), all on a temporary data folder with
the stand-in engine and fake audio devices, through the app's self-test:

- The app starts the hub, the GUI loads in the window (picture of the web
  view checked), the tray icon is created.
- A second start leaves at once and one app keeps running.
- The window's close message hides the window and the app keeps running.
- "Start at login" writes and removes the Run entry (under a test name).
- Switching to Recording mode, starting and stopping a recording and the
  following transcription each change the state, tooltip and menu, and the
  start and stop notifications are sent.
- Ending the hub's process: the app starts a new one within seconds.
- Quit during a recording: the hub leaves with exit code 0 and both audio
  tracks are on disk.
- A hub that already runs is used and is still running after Quit.
- `--background`: no window, tray icon, hub started, page loaded.
- `npm test`: 34 of 34, including a new test for `--managed`.

Not verified: the tray menu and notifications as a person sees them, a start
at a real login, the app on the owner's real data, and another PC.

### Added on 23 December 2026: the installer

`app\build-installer.cmd` builds `app\installer\out\nottee-setup-1.0.0.exe`
(80 MB; 304 MB installed) with Inno Setup 6.7.3.

What was decided and why:

- **Per user, no administrator rights.** No Windows prompt naming an
  "unknown publisher" appears, and the engine's setup can write its Python
  environment into the program folder. (Since 24 December 2026 the first
  box of the installer also offers an install for all users, which asks for
  administrator rights. Up to version 1.3.7 the `engine` folder was opened to the
  PC's users there; since 1.4.0 the engine's environment is per user. All
  users share one meetings folder. Checked only for the per-user choice; the all-users choice was
  never run.)
- **The owner's folder is separate from the program folder.** The installer
  asks for it and writes its place into `nottee.home`. The hub, the engine and
  the app read that file. Choosing the existing nottee folder keeps the
  existing meetings with no copying.
- **Node is carried along** (this PC's `node.exe`, 22.20.0, with its licence
  text). The Python engine (2.3 GB) and the models are not: Recording mode is
  set up after the install, as before.
- **Not signed.** A certificate has to be bought; a self-made one helps only
  on PCs that are told to trust it. Without one, a copy downloaded from the
  internet shows the SmartScreen box.

What was run, all with a test copy under its own name and id in a temporary
folder on this PC: silent install (574 files, no errors in the log); update
over it (kept the owner's folder and the Python environment, removed a stale
file); the installed app on a test port (hub started from the bundled Node,
page loaded, meetings folder created in the chosen folder and nothing in the
program folder); the stand-in engine and the MCP server from the installed
copy; an install attempt while the app ran (refused); removal (program folder,
Start menu, uninstall entry and start-at-login entry gone, the owner's folder
kept). The pages were stepped through once: the folder page appears, and a
folder inside the program folder is refused.

Not verified: the real installer on the owner's profile, another PC, a
downloaded copy, Recording mode set up inside an installed copy, a path with
non-English letters.

### Added on 24 December 2026: the captions-only mode removed (version 1.1.0)

The owner asked for the captions-only section (v1) to be removed completely
and for the caption-only data to go with it. This withdraws decision D9.

- **No switch.** `config.mode`, the Captions | Recording switch in the window
  and `PUT /api/v2/mode` are gone. The hub starts the engine when it starts.
  A settings file that still holds `mode` is read without it; if it said
  `captions`, the Markdown copies are written once more so recorded meetings
  show their transcript.
- **What stays of the caption side.** The extension is unchanged: it reports
  when a meeting starts and ends (decision D6) and pushes Meet's captions.
  The captions are the live view, the lines next to the transcript, the name
  suggestions (D7) and half of the checks by ear, so `entries` are still
  stored and never rewritten.
- **A meeting that could not be recorded** (engine not installed or failed, a
  second meeting at the same time) keeps its captions, is marked
  `not-recorded` with the reason, and is read in the plain reader with that
  reason above the captions. Dropping such a meeting would hide that
  something went wrong.
- **Readers of a meeting** (`store.effective()`): the Whisper transcript when
  there is one, otherwise the captions.
- **The Windows app** no longer has a "capturing captions" state; its idle
  text is "Ready to record".
- **The owner's data.** One meeting had captions only (21 December 2026, 304
  caption lines, never recorded). It was moved to `data\trash` through the
  running hub's delete route, not erased. The two recorded meetings were not
  touched.
- **Tests.** The two tests for the switch were removed; the test with two
  meetings at once now also checks that the unrecorded one is read from its
  captions. `test/hub.test.js` and the e2e runner point
  `NOTTEE_ENGINE_PYTHON` at a file that does not exist, so they run without
  an engine and never start the real one.

Earlier sections of this document describe the switch as it was built; they
are left as the record of that time.

### Added on 24 December 2026: engine setup from the window, browsers found (version 1.2.0)

The owner found `engine\setup.cmd` inconvenient and asked for the setup to be
started from the app, and for the extension to be installed automatically
where a browser exists.

- **Engine setup.** The Setup page has a button, "Install the recording
  engine" ("Repair or update" once it is installed). It asks with the
  download sizes, then the hub runs `engine\setup.cmd auto models` and the
  page shows the output line by line, with a Stop button. `setup.cmd` got
  the `auto` argument for this (no key presses, no questions); run by hand it
  behaves as before. The engine is stopped for the duration and started
  again afterwards. The tray shows "Setting up the recording engine".
  A failed engine can be started again from the page.
- **Browsers.** `server/browsers.js` looks for Chrome, Edge, Brave, Vivaldi
  and Firefox in the usual folders and in Windows' "App Paths" registry
  entries (read only). The Setup page lists the ones found, whether each
  one's extension has checked in, a button that opens that browser at its
  extensions page and a button that copies the folder to pick.
- **Why not fully automatic.** Checked on 24 December 2026 in the vendors'
  documentation. Chrome on Windows installs an extension from the registry
  only when its update address is the Chrome Web Store, and never from a
  local file; the key is under HKLM, which needs administrator rights.
  Chrome 137 removed `--load-extension` from branded builds. Edge documents
  the same registry route. Firefox does not keep an unsigned extension.
  So an install without clicks needs the extension published in the Chrome
  Web Store and Edge Add-ons and signed by Mozilla first. That is the
  owner's step (accounts, review); after it, an elevated installer step
  could register the store ids. Not built.
- **Verified.** With stand-ins in `npm test`: the setup run (output, a
  failure, stop, one at a time, a meeting during the setup is marked as not
  recorded) and the browser list (only the browser's own page is opened).
  For real: a test copy installed in a folder with a space in its name, the
  engine set up through the route in 7 minutes (packages from the pip cache,
  the 1.56 GB of models downloaded and their checksum checked), and the
  engine then starting by itself and finding the graphics card. The test
  copy and its folder were removed afterwards. Detection on this PC found Edge, Brave and Firefox.
- **Not verified.** The button pressed by a person in the app window; a
  setup that downloads the packages on a PC without a pip cache; a PC
  without Python 3.11; what each browser shows when the button opens
  it; Chrome (not installed on this PC); Vivaldi.

### Added on 24 December 2026: a setup that can be paused and continued (versions 1.3.2 and 1.3.3)

The owner stopped a running setup and got a crash text; then asked for a
progress bar, a pause, and a download that continues.

- **An unfinished setup is not an installed engine.** `setup.cmd` leaves
  `engine\setup.unfinished` from its start until the packages are installed
  and load. While it is there the engine is not started, and the Setup page
  offers "Continue the setup".
- **nottee downloads the packages itself** (`engine/fetch_wheels.py`, only
  the standard library and pip's own copy of `packaging`): into
  `engine\.wheels`, in pieces of 8 MB fetched 16 at a time, each piece
  continued after a pause, each file checked against the SHA-256 that
  pypi.org publishes, then installed without the network. pip's own download
  is the fallback. The folder is removed when the setup has finished.
- **Progress** on the Setup page: a bar, megabytes, speed, time left. Pause
  ends the setup's processes; continuing carries on at the same byte.
- **A mirror, only when ticked.** Measured on the owner's line (34 Mbit/s):
  the official file server gave 60 to 80 kB/s per connection and 150 to 530
  kB/s with 16 to 32 connections; a mirror at Tsinghua University gave 1.4
  to 3.4 MB/s. The tick box is off by default and not remembered; the
  checksums still come from pypi.org.
- **Verified.** With a stand-in script in `npm test` and in the browser
  (start, progress, pause, continue, an error, a restart with an unfinished
  setup). The downloader for real on three packages (42 MB): cut off at 3.2
  MB, continued from there, installed; through the mirror in 29 seconds
  where the official server took 259. The owner paused and continued a real
  setup once with the first version of the downloader.
- **Not verified.** The whole 1.4 GB from start to end with the downloader
  as it is now, on the official server or the mirror.

### Added on 24 December 2026: review and fixes (version 1.2.1)

Five reviewers read the whole code base; the findings are in
`docs/REVIEW-2026-12-24.md`, with a table of what was fixed. In short:

- **A stored meeting is never overwritten because it could not be read**, and
  a transcript file that cannot be written no longer blocks saving.
- **Recording parts are joined without removing anything first.** A recording
  that was not closed normally (the engine gone, no answer, a full disk) is
  collected through the new engine route `/record/recover`.
- **Joining a meeting again during its transcription** ends that
  transcription; the whole recording is transcribed afterwards. This is the
  case that came close to the meeting of 23 December 2026.
- **"Labelled" by itself** needs the owner's confirmed name on every speaker
  group, so audio is no longer compressed on the strength of automatic names.
- **Browser extensions** can only hand over meetings; they cannot read or
  delete anything.
- **The installer** refuses a program folder with something else in it.

Verified with `npm test` (41 tests, including 7 new ones and 7 new engine
unit tests), `npm run test:v2-real`, and a test install in a temporary
folder. Not verified: any of it on a real meeting, a really full disk, a
file really held by antivirus (the tests use stand-ins for both).

### Added on 24 December 2026: backup and restore (version 1.3.0)

The owner asked for a backup of the whole settings and all recordings to a
folder set in Settings, with backup and restore started only by hand, three
checks before each (settings version, dependencies, requirements), and the
widest compatibility between versions.

- **Where:** `server/backup.js`, routes `GET /api/backup`,
  `POST /api/backup/check` and `POST /api/backup/run`, and a section on the
  Settings page. The folder is `config.backup.dir`.
- **What a backup is:** plain copies of `meetings`, `transcripts`, `audio`
  and `people` in the layout of the data folder, the settings file, a
  manifest (`backup.json`: every file with size, time and SHA-256, the
  versions that wrote it, counts, the last 30 runs) and a `README.txt`.
  Models and the trash folder are left out.
- **Incremental:** a file is copied when its size or time differs from the
  manifest. Each copy is written under a temporary name and renamed.
- **Nothing is erased:** see the rules in `CLAUDE.md`.
- **Compatibility, three layers.**
  1. The layout is the data folder's own, readable without nottee.
  2. The manifest says which format wrote it and the oldest reader that can
     restore it (`format.minReader`). A reader refuses only when that is
     above its own. Unknown keys are kept on the next backup.
  3. The settings file now carries `settingsVersion` (2). A file without it
     is format 1 (versions 1.0 to 1.2.1). `migrate()` brings older settings
     up; settings from a newer version keep their number and their unknown
     keys.
- **A restore keeps** this PC's port, data folder and backup folder, clears
  a copy folder that does not exist here, closes meetings that were running
  when the backup was made, and restarts the engine so it reads the people
  and recordings again.
- **Verified** with `npm test`: a round trip with a recording and a people
  folder, incremental runs, removed files, the checks that stop a run (no
  folder, inside the data folder, a meeting recording or live, a damaged
  manifest, a missing file, a format that cannot be read), settings of
  version 1.0 and of an invented newer version, and that no secret reaches
  the page. By hand in the browser on a demo hub: the checks, a backup and
  the restore check.
- **Not verified:** a backup of the owner's real data; a backup of many
  gigabytes (speed, a drive unplugged half-way); a network drive or a FAT
  drive; a restore on another PC; a restore between two really different
  nottee versions (the tests rewrite the manifest and settings by hand).

### Added on 24 December 2026: the echo delay on a real meeting (version 1.3.3)

Measured on a copy of the one real recording with both tracks (88 minutes,
loudspeakers); the numbers and the method are in
`docs/REVIEW-2026-12-24.md` under "Measured and fixed in version 1.3.3".

- The recorder had put 100 ms of silence into the microphone track 90 times,
  whenever a chunk arrived late. The delay between the tracks therefore
  jumped between 70 and 380 ms, and echo removal, which used one delay for
  the whole meeting, judged the meeting as "no echo" and did nothing.
- `echo.py` now follows the delay in windows of 4 seconds. The limits at its
  top (`CLEAR_PEAK`, `ECHO_WINDOWS`) come from that recording. Change them
  only with a measurement.
- `recorder.py` holds a late chunk back for 0.3 seconds (`HOLD_S`) and puts
  silence in only when the chunks after it show that sound is missing.
- `drop_echo_lines()` keeps a line of three words or fewer when the echo
  remover found hardly any echo in it.
- Since 1.15.2 a microphone line is also looked at word by word
  (`cut_mixed_lines()`, `word_share()`). Whisper sometimes writes the end of
  somebody's sentence and the owner's answer as one line; it is cut where the
  echo ends. A line with more than 90% echo by energy (`LINE_ECHO`) is dropped;
  the average over the seconds, used alone before, also counts the pauses.
  Measured on 28 December 2026 on copies of the two real meetings with loudspeakers,
  counting the words in the owner's lines that repeat what the others said at that moment
  while most of the sound was echo: 68 before and 15 after (88 minutes, 1,920
  words in the owner's lines), 9 before and 0 after (39 minutes, 481 words, not used for
  choosing the limits). The words taken out were 24 and 26 dB quieter than the
  owner's. In 24 slightly changed copies of a simulated meeting the fault
  came up once, and is gone. Nobody listened to the lines: these are counts.
- Memory: about 1.8 GB of main memory per hour of audio for one track, 3.5 GB
  on the graphics card whatever the length.
- Not verified: the recorder change on the real microphone, and a new real
  call recorded with it. The owner's recording of 23 December gets the echo
  removal through "Transcribe again".

### Added on 24 December 2026: a changed output device is followed (version 1.3.4)

When Windows gets a new default playback device during a recording, the
recorder moves the computer's sound to it (`_follow_default()` in
`recorder.py`, `default_endpoint()` in `audio_io.py`). A device chosen by
name on the Setup page is kept. The meeting gets the note `system-moved`.
Tried with fake devices and, with a pretended change, on the real loopback
device; never with a headset really plugged in during a call. Details:
`docs/REVIEW-2026-12-24.md`, "E2 fixed in version 1.3.4".

Version 1.3.5 adds the other half: a track that has no device (it
disappeared, or there was none) is opened again with a fresh device list
when Windows names another default for its kind. Before, the recorder
looked in the device list it had read at the start, so a microphone plugged
in later, or one that came back under another name, was never found.

### Added on 24 December 2026: the installer's page for the programs nottee needs (version 1.3.7)

The owner did not want a second copy of Node.js on a PC, and asked for a
page that shows what is there, installs or updates what is ticked, and for
one public file that names everything nottee downloads.

- **`dependencies.json`** in the repository root is that file: programs
  (Node.js, Python 3.11, WebView2 runtime, Visual C++ libraries, NVIDIA
  driver) with the lowest version that works, the recommended one, the
  address, size and checksum; the pinned Python package files; the models;
  the package mirror. `scripts/make-installer-deps.js` turns it into the
  installer's table at build time.
- **The page** lists each program with the version found. A missing Node.js
  is ticked and cannot be unticked; everything else can. Recommended
  versions on 24 December 2026: Node.js 26.15.1 (Active LTS) for a PC
  without Node.js, 24.24.0 and 22.24.0 for PCs that have those lines,
  Python 3.11.9. nottee's tests pass on Node.js 22, 24 and 26.
- **The installer no longer bundles Node.js** (its file is 62 MB instead of
  83 MB) and removes the copy an older version left in `runtime\`.
- **Verified** with a test copy in a throwaway folder, as dry runs (download
  and checksum, but nothing installed): what this PC has was read correctly;
  seven made-up situations (everything missing, Node.js too old, on a line
  that is no longer supported, on line 24, from another tool, from another
  tool and too old, an old NVIDIA driver) gave the intended decisions; the
  four downloads arrived and passed their checks; with Node.js missing and
  nothing ticked the installer stopped and left the program folder alone.
  The page and the summary page were looked at in pictures of the window.
- **Not verified:** a program really being installed or updated by the page
  (the Node.js, Python, WebView2 and Visual C++ installers were never
  started), the Windows permission prompt, a tick being changed by hand, an
  all-users install, a download that fails half-way, and the app starting
  right after Node.js was installed for the first time.

### Added on 25 December 2026: the open security points closed (version 1.4.0)

The audit's open list was worked through one by one; the table with what
was checked for each is in `docs/SECURITY-2026-12-24.md` under "Fixed in
version 1.4.0". In short:

- **The hub has a key.** It is a file in the owner's Windows profile. The
  API answers only to who holds it; the app gives it to its window, and a
  browser is let in through an address that works once. The two routes an
  extension uses stay open and are limited in what they accept.
- **The engine's environment is per user** in an install made with
  administrator rights, so no program folder is writable by other accounts.
- **Every Python package is pinned to one file by checksum**, and so is the
  speaker-splitting model. A download without a fixed checksum is run only
  with a valid signature of its maker.
- **Not verified:** an install with administrator rights (the per-user
  engine there, the write access taken back on an update); two Windows
  accounts on one PC; a program really trying to pose as the hub; the
  window of an installed copy after an update from a version without the
  key.

### Added on 25 December 2026: the extension is paired with the hub (version 1.5.0, extension 1.3.0)

The last open point of the audit that code could close. The Setup page gives
out a pairing code, the owner pastes it into the extension's popup, and from
then on the hub takes meetings only from that extension and the extension
hands meetings only to that hub. The design and what was checked are in
`docs/SECURITY-2026-12-24.md` under "Fixed in version 1.5.0".

- **What the owner has to do once per browser:** load the extension, press
  "Pair a browser" on the Setup page, paste the code into the popup.
- **Until then nothing from that browser is recorded,** and every place that
  can say so does: the window's side bar, the tray icon, the popup, the
  toolbar badge and a note in the Meet tab. The captions stay in the browser
  and arrive after the pairing.
- **Not verified:** Firefox; the tray icon's text read by a person; a
  browser that was paired and then had its extension removed and loaded
  again (it gets a new name and has to be paired again).

### Added on 27 December 2026: one flow for setup and updates (version 1.9.0)

The owner asked for updates from inside nottee and proposed an installer of
nottee's own for the engine and the updates. Decided together: the installer
stays (rights, uninstall and shortcuts are solved there), and nottee leads
through everything after it. How it works is in `CLAUDE.md` under "Updates".

- **Verified:** hub tests; the engine's follow-up with a stand-in setup; the
  engine of the second PC is seen as up to date (35 packages); an installed
  test copy updated itself from 1.8.9 to 1.9.0 in 15 seconds after the click,
  with its meeting and settings kept, and refused while a meeting was live.
- **Changed the same day at the owner's wish:** the Setup page became part of
  Settings, technical details went to `engine-setup.log`, and everything that
  takes a while got a progress bar. The bar of the models was measured on a
  real download (the first 200 MB, about 5 MB per second); every state of the
  two buttons was looked at in Chromium with answers made up for the hub.
  The one page was too long, so it got four tabs; each was looked at in
  windows of 1366 x 768, 1100 x 900 and 420 x 800 pixels.
- **Verified on 28 December 2026 on the second PC:** GitHub itself as the
  source and an install for all users, 1.9.0 to 1.9.1, 17 seconds from the
  click until the page was drawn again.
- **Not verified:** refusing the administrator prompt,
  an update that brings new engine packages, a whole engine setup with the
  new bar.

### Added on 27 December 2026: the browser is connected with one click (version 1.8.0, extension 1.4.0)

The owner found the pairing code inconvenient. The extension now reaches
nottee's connector through the browser ("native messaging"), nottee asks
"Connect Chrome to nottee?", and one click connects them. The design and its
limits are in `docs/SECURITY-2026-12-24.md`.

- **Why not a certificate or a search for the port:** a certificate would
  have to be trusted by all of Windows and still not say which extension
  calls; any program can answer on a port.
- **Verified:** hub and connector tests; the whole way in real Chromium,
  Edge 159 and Firefox 162 with the simulated Meet page, the connector
  registered for the test browser. In Firefox the question stayed open for
  35 seconds without the browser putting the extension to sleep. A test copy
  of the installer wrote its three registry entries and removed them again,
  and its connector brought the hidden window of the installed app to the
  front.
- **Not verified:** Brave; an install for all users with these entries; the
  click starting nottee when it is not running; the owner's own Chrome.

### Added on 25 December 2026: coding standards and a clean-up pass (version 1.5.1)

No change in what nottee does, apart from one fix in the installer.

- **Fixed: a wrong message at the end of every install.** The installer's
  page "Programs nottee needs" (new in 1.3.7) showed "Not everything you
  ticked was installed" with an empty list after an install in which nothing
  had gone wrong. A condition was written so that Pascal read it differently
  than meant. Seen in the log of a silent install of the test copy built
  before the fix; gone in the log of the one built after it. A failed
  download no longer shows two messages.
- **What a public repository is expected to have:** `LICENSE` (MIT, as
  `package.json` already said), `CONTRIBUTING.md`, `SECURITY.md`,
  `CHANGELOG.md`, `.editorconfig`, line endings fixed in `.gitattributes`, a
  pull request template and a CI workflow (lint, the tests on Node 20, 22
  and 24, and a check that the built extension matches `extension/src`).
  The workflow has never run: nothing was pushed.
- **Linters.** ESLint 10 for the JavaScript (`eslint.config.js` imports
  nothing, so there is still nothing to `npm install`; `npm run lint`
  fetches ESLint with npx) and Ruff for the Python (`ruff.toml`). Both are
  clean. The Python was formatted by Ruff. The JavaScript was not put
  through a formatter: Prettier would have rewritten about 8,000 of its
  12,000 lines, and the GUI has too few tests to check that by more than
  trust.
- **Clean-up.** Three read-only reviews (hub and GUI, engine, app with
  installer and documents) looked for unused code and stale text; each
  finding was checked against the code before it was applied. Removed:
  unused variables, parameters, attributes and settings keys; two engine
  routes, one hub route and one extension message that nothing called; an
  old one-delay echo helper only a test used; a branch for a bundled
  Node.js that no install can reach. A test that compared a value with
  itself now checks the real one. The installer build now builds the
  extension copies first, and installs `LICENSE`.
- **Documents** were corrected where they disagreed with the code or with
  each other (package sizes, the tray icon's colours, how many routes an
  extension may call, the engine folder in an install for all users).
- **Left as it is, on purpose:** result fields the engine writes that
  nothing reads (kept as diagnostics); parameters with a default no caller
  changes; the pre-flight's own copies of a few engine helpers (it must run
  before the engine's packages are checked). Found then, fixed in 1.5.2: a
  model download that failed during the setup still ended with "Setup
  finished".
- **Checked:** `npm test` 58 of 58, and 29 of 58 with 29 skipped in a fresh
  copy of the tracked files without the engine's environment (what the CI
  will see); the 51 engine unit tests; the pre-flight's self-test; the
  extension end to end in Chromium, 14 of 14; `npm run test:v2-real`; the
  app and a test copy of the installer built, installed and removed
  silently in a temporary folder. **Not checked:** the CI workflow on
  GitHub, the app's self-test after the two small C# changes, an install
  through the installer's pages.

### Added on 25 December 2026: a failed model download stops the setup (version 1.5.2)

`preflight.py --download-models` always ended with exit code 0, so
`engine\setup.cmd` said "Setup finished" when a model had not arrived. It now
ends with 1 when a download was tried and failed, and, when the download was
agreed to beforehand (`--yes`, the setup the window starts), also when a
model is still missing for another reason such as too little disk space.
Answering "no" to the question is still not an error. `setup.cmd` then stops
with "the models could not be downloaded"; the packages stay installed, so
the engine starts and records, and "Continue" on the Setup page tries the
models again.

Checked: four unit tests that put failing and working stand-ins in place of
the downloads (no real download), `npm test`. Not checked: a real download
that fails in the middle, and the message on the Setup page after it.

### Added on 27 December 2026: after the meeting (version 1.7.0)

- **Minutes** (`server/minutes.js`, `server/public/minutes.js`). A draft and
  an approved text lie on the meeting record. Claude hands in a draft with
  the MCP tool `save_minutes_draft`; only the owner approves it, in the
  window. Approved minutes are the first section of the Markdown copy. Their
  headings are moved down there, so that the file keeps one outline.
- **Actions** (`server/public/actions.js`, `GET /api/v2/highlights`). The
  highlights of all meetings on one page. `done` is a time on an action item
  or a question.
- **Export audio** (`engine/nottee_engine/clip.py`). The hub sends the parts
  to keep; the engine cuts them out, fades 10 ms at each join, mixes the
  tracks and writes MP3 or FLAC in a process of its own. Undo and redo for
  trimming were already there since 23 December 2026.
- **Update check** (`server/updates.js`), off by default.
- **Checked:** the hub, MCP and engine tests, among them: a draft is not in
  the Markdown copy, an edited draft is not replaced, a program that took
  the hub's port gets neither the key nor the minutes, no request before the
  update check is switched on, an exported file has the length asked for and
  the recording's checksums stay the same. The pages were driven in Chromium
  on a simulated meeting, where both exported files were decoded and had the
  right length. The update check was run once against the real GitHub.
- **Not checked:** a draft written by Claude itself from a real meeting, an
  export of a real recording, and listening to an exported file by ear.
  Two hours of test noise on two tracks took 23 seconds as MP3 and 8 seconds
  as FLAC (27 MB and 182 MB).

### Deferred to v3: training on the checked lines

The owner's plan: listen to each line, choose whether Meet or Whisper was
closer, and correct it where needed. That yields two things per line, both
already stored by the review above:

1. which source was closer (an accuracy score for Whisper and for Meet on
   the owner's meetings), and
2. the true text for that stretch of audio (start, end and track are on the
   segment; the audio is in `data/audio/<id>/`).

What v3 has to add: an export of (audio span, true text) pairs, a separate
training environment (fine-tuning needs PyTorch, which the engine leaves out
because of the GTX 1080 Ti), conversion of the tuned model back to
CTranslate2, and a held-out set to measure whether it got better. Open
points: Meet's captions are in the spoken language while the transcript is
in English, so "Meet closer" on a Malayalam line gives Malayalam text, not
the English target; a useful gain usually takes hours of checked audio; and
the audio of a checked meeting must not be deleted by the retention setting
before it is exported (today retention does not look at reviews).

### Changed on 28 December 2026: Whisper gets no name hints (after 1.9.2, not released)

The first real Google Meet call recorded with an installed nottee (1.9.2 on
the first PC, 39 minutes 13 seconds, English and Malayalam, eight people in
the captions) came out with 43 of 295 lines holding only participant names,
and with 2,806 words where Meet's captions of the same call have 5,722.

- **Cause, measured on a copy of that recording.** The names went to Whisper
  as `hotwords`. The same computer-sound track, same model and settings:

  | Hint words given | Lines | Words | Lines of names only |
  |---|---|---|---|
  | none | 542 | 5,372 | 0 |
  | the first 4 | 307 | 4,330 | 8 |
  | the first 10 | 256 | 3,481 | 17 |
  | all 22 (as 1.9.2 did) | 161 | 1,774 | 42 |

  Whisper wrote the end of the name list in place of speech, over stretches
  of up to 35 seconds, and its other lines became longer and poorer (half of
  them over 4.3 seconds against 2.8 without hints). The measurement of
  21 December, on synthetic English speech, did not show this.
- **What changed.** `Transcriber.transcribe()` gives Whisper no hotwords and
  no prompt. The list is used afterwards: `respell()` in
  `engine/nottee_engine/transcriber.py` corrects a word that Whisper itself
  wrote as a name (a capital letter, not at the start of a sentence) and that
  is one letter away from exactly one listed name (two letters for names of
  seven letters or more). What it changed is stored as `whisper.respelled`
  and shown above the transcript. In Settings the field is now "Names to
  spell your way".
- **Measured with the whole changed pipeline on the copy** (both tracks, echo
  removal, speakers): 635 lines and 5,882 words (1.9.2: 295 lines and 2,806
  words), no line of names only, no line of three or more words repeated
  four times, 12 speaker groups as before. Minutes with at least 100 caption
  words in which the transcript had under 30% of them: 11 before, 1 now (the
  last one, of which only 13 seconds were recorded). Seven spellings of
  names were corrected. The run took 7 minutes 44 seconds where the original took about 16.
- **Not checked:** nobody listened to the recording to see whether the new
  lines say what was said, or whether every corrected name is the right
  person; word counts against captions are the only measure. The owner's stored transcript of
  that meeting is unchanged until he presses "Transcribe again".
- Verified by five unit tests (`NameSpellingTests`; one checks that the model
  is called without hotwords, prompt or prefix).

### Not built

- **Per-application capture** (only the browser's sound). Windows offers it
  from Windows 10 version 2004 through a different API than the capture
  library uses; it needs a small native helper. Until then everything the
  default output plays is recorded, including notification sounds.
- **A lasting local copy of the wheels** (risk table). The versions are
  pinned, and the setup downloads the files into `engine\.wheels`, but it
  removes that folder when it has finished.
- **`large-v3`.** The setting accepts it and the code paths are the same, but
  the model was not downloaded or run.

### Not verified (each needs the owner or real meetings)

- A real Google Meet call recorded and transcribed from start to end.
- The real microphone, and echo removal with the real room and loudspeakers.
- Malayalam and mixed speech in real meetings, beyond one 30-second sample.
- Recognition of real people across real meetings. The measurement Phase 5
  asks for has only been done on two synthetic voices.
- A meeting longer than a few minutes recorded in real time, and clock drift
  between the tracks over hours.
- Low disk space, a device unplugged in the middle of a real recording, and
  the engine being killed in the middle of a real recording (the code paths
  exist and the first two are covered with fake devices where possible).
- The GUI in Firefox, and with a screen reader.
- The recorder as changed in versions 1.3.3 to 1.3.5 on a real call: late
  chunks held back, a headset really plugged in, a microphone really
  unplugged and another one plugged in.
- "Transcribe again" on the real meeting of 23 December 2026 with the new
  echo removal (measured on a copy only).
- The pass checks of Phases 2 to 5.

## Risks

| Risk | Likelihood | Response |
| --- | --- | --- |
| Capture library does not see the devices on this PC | Medium | Phase 1 exists to find out. Alternative: the `soundcard` package, or a small native helper |
| GPU stack breaks on a package update | High without pinning | D5. Keep a lock file and the wheels in a local cache |
| Whisper medium is weak in your language or with mixed languages | Unknown | Phase 1 sample. Options: fix the language per meeting, try large-v3 (should fit in 11 GB, to be measured) |
| Whisper invents text during silence | Known behaviour | Voice-activity filtering; no carry-over of previous text |
| Speaker splitting confuses similar voices or overlapping speech | Certain, sometimes | Manual correction is quick by design; confidence is always shown |
| Several people on one remote microphone | Certain when it happens | They can be split and labelled, but with lower accuracy |
| Clock drift between the two tracks in long meetings | Low | Timestamp at capture; check in Phase 2 with a two-hour recording |
| Audio fills the disk | Medium | Retention setting; show space used |

## Privacy and consent

- A voiceprint is biometric data. It stays in `data/people`, is never
  uploaded, and each person can be deleted completely.
- The Drive upload sends transcripts only, never audio or voiceprints.
- Recording other people needs their knowledge, and in many places their
  consent. The recorder shows clearly when it is running.

## Open questions

All three were answered by the owner on 20 December 2026. None is open.

1. **Headphones or loudspeakers in most meetings?** **Loudspeakers.** The
   microphone track therefore also contains the other people. Echo removal
   moves from Phase 6 into Phase 3, because without it their speech would be
   transcribed twice and the "your track is you" rule (D2) would not hold.
2. **Which languages are spoken in your meetings, and are they mixed within
   one meeting?** **English and Malayalam, mixed within one conversation.**
   The owner wants one transcript that is entirely in English. See "English
   transcript from mixed speech" below.
3. **How long should audio be kept after a meeting is labelled?** A setting
   with four choices, default **"Keep all compressed"**:
   - Keep all compressed (default): after labelling, convert both tracks to a
     small lossy file and keep it.
   - Keep all lossless: nothing is converted or deleted.
   - Delete after 30 days.
   - Delete after 7 days.

   Audio is always lossless until the meeting is labelled. Rough sizes, to be
   measured in Phase 2: about 115 MB per hour of meeting lossless, about
   15 MB per hour compressed. The compressed format (Opus is the candidate)
   is chosen in Phase 6 and must stay playable in the GUI's waveform view.

Also decided on 20 December 2026: v1 and v2 are switchable from one GUI
without either losing function. See D9.

## English transcript from mixed speech

The owner's meetings mix English and Malayalam, and the transcript should be
entirely in English.

- Whisper has two tasks. "transcribe" writes each language as it was spoken.
  "translate" writes English whatever was spoken; English speech passes
  through as English. faster-whisper 1.2.1 offers both (`task`), and with
  `multilingual=True` it detects the language again for every segment instead
  of once per recording, which is what mixed speech needs.
- The English transcript therefore comes from Whisper's translate task, in
  one pass over the audio. No second model and no online service.
- Known limits, to be measured and not assumed: Malayalam is one of Whisper's
  weaker languages, and medium is weaker at it than large-v3. Switching
  language inside one sentence is the hardest case. The translate task
  paraphrases, so it is less literal than a transcript. `large-v3-turbo` is
  not an option: it was not trained for translation.
- The pre-flight writes every test track twice, as spoken and in English, so
  the owner can judge both on real speech before anything else is built.
- If medium is not good enough: try `large-v3` (same code, about 3 GB of
  model, GPU memory to be measured on the 11 GB card).
- Phase 3 stores both when asked for: the English text is the transcript, and
  the as-spoken text is kept beside it so a doubtful translation can be
  checked against what was said. Whether to keep the as-spoken text is the
  owner's choice; it doubles the transcription time.

## Sources checked for this plan

- faster-whisper requirements (CUDA 12, cuDNN 9): https://github.com/SYSTRAN/faster-whisper
- PyTorch ending CUDA 12 wheels after 2.14: https://dev-discuss.pytorch.org/t/notice-cuda-12-6-wheels-will-no-longer-be-published-from-pytorch-2-15-drops-maxwell-pascal-volta/3432
- CUDA 13 and older GPU generations: https://dev-discuss.pytorch.org/t/introducing-cuda-13-2-and-deprecating-cuda-12-8-release-2-12/3337
- NVIDIA driver end of life for GTX 10 series: https://www.tomshardware.com/pc-components/gpus/nvidia-confirms-end-of-game-ready-driver-support-for-maxwell-and-pascal-gpus-affected-products-will-get-optimized-drivers-through-october-2025
- sherpa-onnx (speaker diarization and identification, Windows): https://github.com/k2-fsa/sherpa-onnx
- PyAudioWPatch (WASAPI loopback): https://pypi.org/project/PyAudioWPatch
- pyannote community-1 (considered, not chosen because it needs PyTorch): https://huggingface.co/pyannote/speaker-diarization-community-1
- Anarlog source, for how its capture fails: https://github.com/fastrepl/anarlog
- cuDNN release notes (older GPUs deprecated in 9.9.0, removed in 9.11.0): https://docs.nvidia.com/deeplearning/cudnn/backend/latest/release-notes.html
- cuDNN support matrix: https://docs.nvidia.com/deeplearning/cudnn/backend/latest/reference/support-matrix.html
- CUDA release notes (driver 576.02 or newer for CUDA 12.9; older GPUs removed in CUDA 13.0): https://docs.nvidia.com/cuda/cuda-toolkit-release-notes/index.html
- CTranslate2 installation and releases: https://opennmt.net/CTranslate2/installation.html , https://github.com/OpenNMT/CTranslate2/releases
- sherpa-onnx speaker models: https://k2-fsa.github.io/sherpa/onnx/speaker-diarization/models.html

Nothing in this plan has been run on the target PC yet. Library choices marked
"to confirm" are decided by the Phase 1 results. The CTranslate2 installation
page still names cuDNN 8 while the faster-whisper page and the ctranslate2
releases name cuDNN 9; the pre-flight settles which one loads.
