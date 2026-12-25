# Changelog

What changed in each version of nottee. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the versions
follow [Semantic Versioning](https://semver.org). The details of each version,
with what was measured and verified, are under "As built" in
[docs/PLAN-v2.md](docs/PLAN-v2.md).

## Unreleased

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
