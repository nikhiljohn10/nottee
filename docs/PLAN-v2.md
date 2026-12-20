# nottee v2 plan: local recording, Whisper, and speaker recognition

Written 20 December 2026. Status: **Phase 1 (pre-flight) is built and waiting
to be run on the target PC.** Nothing after Phase 1 has been started.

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
| D9 | v1 (captions) and v2 (recording) stay **separate and switchable in one GUI** | The owner must be able to go back to captions at any time without losing anything. See "v1 and v2 side by side" |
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
