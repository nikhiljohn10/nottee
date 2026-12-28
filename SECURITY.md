# Security

nottee keeps recordings and transcripts of meetings on the owner's PC, so a
weakness in it can expose private conversations. Reports are welcome.

## Reporting a weakness

Please do not open a public issue. Use **Report a vulnerability** on the
repository's Security tab on GitHub
(<https://github.com/nikhiljohn10/nottee/security/advisories/new>). That
report is visible only to the maintainer.

Include what you did, what happened, the nottee version (in Settings,
under Engine and updates) and the Windows version. Never attach a real recording, transcript or
settings file: the settings file can hold a Google token.

## Which versions get fixes

Only the newest version. There are no back-ports.

## What is protected, and how

- The hub listens on this computer only (127.0.0.1). Reading or changing
  meetings needs the hub's key, and a meeting is taken only from the window
  or from a browser extension that was paired with the hub.
- The extension sends captions to the hub on this computer and nowhere else.
- Every download is pinned by version and checksum in
  [dependencies.json](dependencies.json) and the engine's requirement files.
  The two Microsoft installers that have no fixed version are run only when
  they carry a valid Microsoft signature.
- Voiceprints never leave the PC, except into a backup the owner starts.

The audit of 24 December 2026, with what was fixed and what is still open, is
in [docs/SECURITY-2026-12-24.md](docs/SECURITY-2026-12-24.md). The installer is
not code-signed, so Windows shows a warning for it.
