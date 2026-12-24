# How Carly uses Google Meet, and why nottee is built differently

Researched 16–17 December 2026 from Carly's public pages and Google's
developer documentation. Carly does not publish its implementation, so the
section on how it gets meeting content is inference and marked as such.

Written for version 1 (captions only). The recording side and the Windows
app came later; see [PLAN-v2.md](PLAN-v2.md).

## What Carly's Google Meet integration is

Carly (usecarly.com) is an AI assistant you email or text. Its Google Meet
integration is an **account connection, not a recorder**:

- You authorize your Google account once from the Carly dashboard
  ([integration page](https://www.usecarly.com/integrations/google-meet/)).
- With that it schedules Meet calls, adds Meet links to invites, reschedules,
  and shares links, through the official Google Calendar API
  ([Google Calendar page](https://www.usecarly.com/integrations/google-calendar/)).
- Its FAQ says plainly that Carly **does not join calls** as a participant.
- "After a Meet wraps up, ask Carly for a summary": it returns who attended,
  what was discussed and next steps. The page does not say where that content
  comes from.

Carly's own blog is not consistent on this: comparison posts say Carly
"records" or "attends" meetings
([example](https://www.usecarly.com/blog/chatgpt-google-meet-integration/)),
while other posts describe it as the thing that works on a recording made by a
separate notetaker ([example](https://www.usecarly.com/blog/meetgeek-alternatives/)).
The integration page's FAQ is the most specific statement, so that is what this
document goes by.

**Inference.** With no bot in the call and only a Google OAuth grant, the only
places post-meeting content can come from are Google's own artifacts: the
transcript / "Take notes for me" document Meet saves to the organizer's Drive,
or the Meet REST API (`conferenceRecords`, `participants`, `transcripts`,
`transcripts.entries`), or a third-party notetaker the user has connected
separately. That fits "ask for a summary after the call" and "works when a
meeting ends".

## Why that route does not meet the goal

The goal is a transcript of **every** meeting. Google's own transcript route
has three gates ([Meet help](https://support.google.com/meet/answer/12849897),
[Meet REST API artifacts guide](https://developers.google.com/workspace/meet/api/guides/artifacts)):

1. Transcripts exist only on paid Workspace editions (Business Standard and
   up, Enterprise, some Education tiers, Workspace Individual). A personal
   Gmail account gets nothing.
2. Someone has to start transcription in each meeting (or the host has to
   pre-enable it per event). It is not automatic.
3. The file lands in the **organizer's** Drive. In meetings you did not
   organize you depend on what the host does and shares. API transcript
   entries are also deleted 30 days after the meeting.

## Options considered

| Approach | Every meeting? | Any account? | Speaker names | Cost / setup | Verdict |
| --- | --- | --- | --- | --- | --- |
| Google transcripts via Drive / Meet REST API (Carly's likely route) | No: host must start it | No: paid Workspace only | Yes | OAuth app | Good add-on, cannot be the core |
| Meeting bot that joins the call (Recall.ai style) | Yes | Yes | Partly | Server, headless browser, speech-to-text; visible bot | Heavy, intrusive, fragile |
| Windows app capturing system audio + local speech-to-text | Yes | Yes | No (one mixed stream) | GPU/CPU heavy, model downloads | Loses who said what |
| **Browser extension reading Meet's live captions** | **Yes** | **Yes** | **Yes** | **None** | **Chosen** |

Caption capture is the approach used by open-source and commercial "bot-free"
notetakers (TranscripTonic, Tactiq and others). Captions are free on every
account, already carry speaker names, and Google does the speech recognition.
The cost is a dependency on Meet's page structure and on captions being on.

## Why a browser extension plus a local hub, not a native Windows app

- The capture has to happen inside the browser tab; a native app adds nothing
  there.
- You use three browsers. Extension storage is per browser, so a small local
  hub gives one library, one web GUI, real files on disk, and one place to
  hang Drive upload and Claude access.
- The hub is a single Node.js process with no dependencies. A Windows wrapper
  would be packaging, not function; `start-nottee.cmd` covers it.

## Design decisions worth knowing

- **Structure over class names.** Meet's CSS class names are obfuscated and
  change. nottee finds the caption area by its ARIA role, caption blocks by
  their shape (avatar + name, then text), and toolbar buttons by their
  icon-font names (`call_end`, `closed_caption_off`), which do not depend on
  the UI language.
- **Corrections are kept, duplicates are not.** Meet rewrites a caption block
  while someone speaks and sometimes corrects earlier words. Each block is one
  transcript line that is updated in place.
- **Snapshots, not deltas, between extension and hub.** The extension stores
  every meeting itself and pushes the whole meeting; the hub merges by line
  number. A missed push, a restart on either side, or the hub being off for a
  day cannot lose or duplicate lines.
- **No bot, no audio.** Only text that Meet already rendered for you is read.
- **Loopback only.** The hub checks Host, Origin and fetch-metadata headers so
  other websites open in your browser cannot read or write transcripts.

## Verified and not verified

Verified here: the hub API, storage, exports, security guards, the Drive
upload flow against a local stand-in for Google's endpoints, the MCP server,
and the Chromium extension end to end in a real browser against a simulated
Meet page (join, auto-captions, live sync, reload, leave, hub offline).

Not verified: a real Google Meet call (needs a signed-in Google account and a
live meeting), Firefox (the same code with a Firefox manifest, not run in
Firefox), a real Google Drive upload, and `start-nottee.cmd` on Windows.
