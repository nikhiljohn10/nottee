# Texts for Partner Center

Pictures are in this folder; they show simulated meetings with made-up names.

## Description

nottee needs two more things: the free nottee extension in the browser you use for Google Meet, and a one-time download inside the app (the recording engine and its speech models): about 3 GB with an NVIDIA graphics card, about 1.7 GB without. Such a card is recommended. Without one, the processor writes the transcripts, which takes longer.

nottee records your Google Meet calls on your own PC and writes them down, with a name on every line. No bot joins your call.

• Records your microphone and the sound of the call as two tracks
• Writes the transcript on your PC with the Whisper speech model
• Tells speakers apart. Name a person once, and nottee suggests the name by voice in later meetings
• Writes mixed-language meetings in English, or as they were spoken
• Click a line to hear it, correct it, or mark it as a decision, an action item or a question
• Drag words to whoever really said them, and hear one speaker alone
• Leave out words or mute a part of the sound, without changing the recording
• Trim, split, search and export
• Records other calls too, with "Record now", and imports sound and video files

Your meetings stay with you. Recordings, transcripts and voiceprints are files in a folder on your PC. There is no account, no analytics and no advertising. Nothing is uploaded unless you set up Google Drive, a copy folder or Claude yourself.

Please tell the people you talk to that you record. In many places the law requires it, sometimes with their consent.

nottee is open source: github.com/nikhiljohn10/nottee. It is not made by, or connected with, Google.

## What's new in this version (2.1.0)

• Edit transcript: see every word under its sound and drag it to whoever said it
• Speakers are told apart better, and names stay when you transcribe again
• Speech that was skipped is heard again, and added when two listens agree
• Silence words, or mute a part of the sound
• Remove echo makes a cleaner copy for listening
• Choose a larger Whisper model, and keep one text for each

## Short description

Records your Google Meet calls on your own PC and writes them down, with a name on every line.

## Product features (one per field)

- Records calls on your own PC, no bot joins
- Transcripts with the names of the speakers
- Recognises people by voice after you named them once
- Transcribes with your graphics card, not in the cloud
- Search, trim, split and export meetings
- Light and dark

## Search terms (one per field)

meeting transcript, meeting recorder, google meet, transcription, meeting notes, speech to text, whisper

## Why runFullTrust

nottee is a desktop app (WinUI 3, .NET). It starts its own local background service (Node.js) and its recording engine (Python) from the package. It records the sound the computer plays through WASAPI loopback and uses the graphics card for transcription. These need a full-trust desktop process. It does not ask for administrator rights and installs no service or driver.

## Notes for certification

No account or login is needed.

To look at nottee without a call or a large download:
1. Start nottee. The window and an icon next to the clock appear.
2. Settings opens from the menu at the top left.

To test recording (downloads about 3 GB, or 1.7 GB without an NVIDIA graphics card, from pypi.org, huggingface.co and github.com after you confirm):
1. Press "Install engine" on the first page and wait until it has finished.
2. Play any video with speech, press "Record now", and press "Stop recording" after about a minute.
3. The transcript appears when it is ready. Without an NVIDIA graphics card it takes longer. No graphics card, driver or other program has to be installed first.

To test with Google Meet: add the extension "nottee: Google Meet transcripts" from the Chrome Web Store (https://chromewebstore.google.com/detail/blobjoldhbdfnabdhljghmmimnhnkglk). In nottee open Settings, Connections, and press "Show a code". Click the nottee button in Chrome and paste the code under "Pairing code". The extension first says that it found no installed nottee; that is normal for nottee from the Store. Then join a call.

nottee closes to the icon next to the clock. "Quit" in that icon's menu ends it. The downloads are the engine's packages and speech models named in dependencies.json; they add no functions beyond recording and transcription.
