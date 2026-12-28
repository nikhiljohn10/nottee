# nottee in the Microsoft Store

State on 28 December 2026: a trial package runs on the second PC. Nothing was
submitted. The installer on GitHub stays as it is; this is a second edition.

## Why a package (MSIX)

The Store signs an MSIX for free, so people who install it from there get no
Windows warning. Our installer (an EXE) would need a bought certificate for
itself and every program file in it (Store policy 10.2.9).

## How it differs from the installed nottee

`app/Store.cs` sees that it runs from the package and sets variables that the
hub, the engine, its setup and the MCP server read before anything else.

| Part | In the Store edition |
| --- | --- |
| Node.js, Python 3.11 | In the package. Python is copied out before the engine is set up: an environment keeps the path of its Python, and the package's folder gets a new name with every update. |
| Meetings and settings | `%USERPROFILE%\nottee` (`NOTTEE_USER_HOME`). Not in the package's folder, which Windows deletes with the app, and not in Documents, which OneDrive may upload. They stay when nottee is removed. |
| Keys, logs, the engine | The package's own folder (`NOTTEE_KEY_FILE`, `NOTTEE_APP_STATE_DIR`, `NOTTEE_ENGINE_HOME`). Windows deletes them with the app. |
| Models | With the meetings, in `data\models`. They stay too (1.5 GB); delete the folder by hand. |
| Browsers | With a pairing code. What a packaged app writes to the registry is seen by no other program, so browsers cannot find the connector, and it is not in the package. |
| Updates | By the Store. GitHub is never asked. |
| Start at login | The package's startup task, off until the owner ticks it. |
| Claude | `%LOCALAPPDATA%\Microsoft\WindowsApps\nottee.exe --mcp`. |

One-click connecting would need the restricted capability
`unvirtualizedResources` with one registry key named. Microsoft decides on it,
and other projects were refused. Not asked for. Do not work around it.

Both editions on one PC: the second one started says that another nottee is
running and starts nothing.

## Building

```
app\build.cmd                              the app
node scripts\build-store.js --trial        a trial beside a real nottee
node scripts\build-store.js                the package to upload
```

The trial has its own name, its own folder (`%USERPROFILE%\nottee-store-trial`)
and takes the Node.js and Python of this PC. Before its first start write a
`nottee.config.json` with another `port` and `engine.port` into that folder. It
is registered with Windows' developer mode:

```
Add-AppxPackage -Register app\store\out\trial\AppxManifest.xml
Get-AppxPackage nottee.trial | Remove-AppxPackage
```

## Checked on 28 December 2026 (trial, Windows 11)

- The package is accepted by Microsoft's packing tool; 133 MB.
- Window, tray icon and hub start from the package, next to an installed nottee.
- Settings say that the Store updates it; the pairing code is shown.
- Claude's start command answers and lists a meeting.
- Start at login switched on and off, nothing in the registry.
- Python copied out and the engine's environment made. The download was
  blocked on purpose.
- Two editions on one port: the message.

## Not checked

- The engine downloaded, recording and transcribing from the package.
- The microphone and Windows' question for it.
- An update of the package with an engine that is there already.
- A browser really paired with the trial.
- Windows 10, Windows' own certification kit, a package from the Store.

## Still needed

1. **Done on 28 December 2026:** the owner registered (personal account) and
   reserved the name "nottee" (Store ID 9MX8C4Q7RPVR). The values are in
   `app/store/identity.json`; a test checks them against each other.
2. `app/store/parts.json` with the official Node.js and Python and their
   checksums, and the licences of both in the package.
3. The privacy policy: it speaks of GitHub's update check only.
4. The listing: the dependency on the browser extension and the download of the
   engine (about 3 GB) at the beginning of the description (policy 10.2.4),
   and notes for the testers, who may have no NVIDIA card.
5. A real call first.
