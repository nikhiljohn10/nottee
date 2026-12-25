# Contributing to nottee

Thank you for looking. nottee is small and built for one purpose: meeting
recordings and transcripts that stay on your own Windows PC. Changes that keep
it small, local and honest about what was tested are the ones that fit.

## Before you start

- For anything larger than a fix, open an issue first and say what you want
  to change and why.
- A weakness that could expose somebody's meetings goes through
  [SECURITY.md](SECURITY.md), not a public issue.
- [CLAUDE.md](CLAUDE.md) holds the rules the code has to keep (under "Rules
  that must hold"). Read the part for the area you touch.

## Set up

You need Windows 10 or 11 and Node.js 20 or newer. The hub has no packages:
there is nothing to `npm install`.

```
npm start            # the hub and the web GUI on http://127.0.0.1:4317
npm test             # hub, Drive flow, MCP server; the recording side when engine\.venv exists
npm run lint         # ESLint over the JavaScript
```

The recording side needs Python 3.11 and, for real transcription, an NVIDIA
GPU: run `engine\setup.cmd`. The Windows app needs the .NET 10 SDK
(`app\build.cmd`). The "Commands" section of CLAUDE.md lists every command.

## Checks to run

| You changed | Run |
| --- | --- |
| anything | `npm test` and `npm run lint` |
| Python in `engine/` or `test/v2/` | `ruff check .` and `ruff format .` (settings in `ruff.toml`) |
| `extension/src/` | `npm run build:ext`, then `npm run test:e2e` |
| the engine's recording, transcription, echo or speaker code | `npm run test:v2-real` |
| the website in `docs/` | `npm test` (it checks every link and anchor), and look at the page on a phone-sized window |
| C# in `app/` | `dotnet format app\nottee.csproj --verify-no-changes` and `app\build.cmd` |

Tests never touch real meetings: they run on temporary folders through the
environment variables listed in CLAUDE.md. Do not point a test at `data/`.

## Code style

- **JavaScript**: plain modern JavaScript, no build step, no framework,
  single quotes, semicolons, two spaces. `eslint.config.js` is the rule set.
- **Python**: formatted by Ruff (`ruff format`), lines up to 120 characters.
- **C#**: the .NET defaults, four spaces.
- `.editorconfig` sets indentation and line endings; `.cmd` files are CRLF,
  everything else LF.
- Comments say why, not what. Messages a person reads are plain sentences.
- Anything that came out of a meeting goes into a page with `textContent`,
  never `innerHTML`.

## What will not be merged

- A runtime dependency for the hub, or a version that is not pinned.
- Anything that sends meeting text, audio or voiceprints off the PC without
  the owner starting it.
- A change that makes a recording start, stop or fail silently.
- A claim of "tested" for something that only ran against the simulated Meet
  page, fake devices or stand-in models. Say which it was.

## Commits, versions and the changelog

- One change per commit, with a subject that says what changed, for example
  `v2: fix endless loop when a second meeting goes live`.
- Versions follow [Semantic Versioning](https://semver.org). The version is
  in `package.json` and `app/nottee.csproj`; the extension has its own in
  the two manifests.
- Add a line to [CHANGELOG.md](CHANGELOG.md) under "Unreleased".

## Releasing (maintainer)

1. Raise the version in `package.json` and `app/nottee.csproj`, and give
   it a section in `CHANGELOG.md`.
2. Push a tag of that version, for example `v1.5.2`.
3. The release workflow builds the installer and the two extension
   packages on a clean Windows machine and puts them into a **draft**
   release with their SHA-256 checksums. It stops if the tag and the files
   name different versions.
4. Look at the draft on the Releases page and publish it by hand.

The installer is not code-signed. Anyone can check that a file was built by
the workflow from that tag with
`gh attestation verify <file> --repo nikhiljohn10/nottee`.

By contributing you agree that your work is published under the
[MIT licence](LICENSE).
