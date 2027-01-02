# nottee in the Microsoft Store

State on 1 January 2027: **live** (package 2.1.0, Store ID 9MX8C4Q7RPVR), at
<https://apps.microsoft.com/detail/9MX8C4Q7RPVR>. A new version needs a new
package and a new submission by the owner. **2.1.0 was submitted and went live on 1 January 2027**.
2.2.0 was published on GitHub on 2 January 2027; its package for the Store is not built yet.
A trial package runs on the second PC. The installer on GitHub stays as it is;
this is a second edition.

## Why a package (MSIX)

The Store signs an MSIX for free, so people who install it from there get no
Windows warning. Our installer (an EXE) would need a bought certificate for
itself and every program file in it (Store policy 10.2.9).

## How it differs from the installed nottee

`app/Store.cs` sees that it runs from the package and sets variables that the
hub, the engine, its setup and the MCP server read before anything else.

| Part | In the Store edition |
| --- | --- |
| Node.js, Python 3.11, Microsoft's C++ libraries | In the package. The libraries lie next to `python.exe`, where Python looks for them; it ignores those the Store could install. Python is copied out before the engine is set up: an environment keeps the path of its Python, and the package's folder gets a new name with every update. |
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
- The whole setup of the engine, by nottee's own button (about 3 GB), and a
  simulated meeting recorded and transcribed on the graphics card, with test
  sound in place of the devices.
- The same with the graphics card hidden (`NOTTEE_NO_GPU=1`): the setup leaves
  NVIDIA's packages out (684 MB in place of about 3 GB), and the processor (Intel
  i5-12400F) had the text of a 45-second meeting 53 seconds after its end.
- A test browser paired with the trial by code, without a connector, and a
  simulated Google Meet call that started the recording by itself. Its
  transcript was there 44 seconds after the recording began, on the graphics
  card, after "Repair engine" had added NVIDIA's packages to an engine set up
  without them.
- Memory: loading the model on the processor takes 5.1 GB at the peak (measured).
- The trial removed and registered again with its data kept: the engine and the
  meetings were still there.
- Two editions on one port: the message.

## Not checked

- Real sound: what the computer plays, the microphone, and Windows' question for it.
- An update of the package by the Store.
- A PC that has none of the C++ libraries, no NVIDIA card or little memory.
- Windows 10, Windows' own certification kit, a package from the Store.

## New package for 2.1.0

Built on 1 January 2027 from the released code and submitted by the owner that day.
Before that the trial was updated from 2.0.0 to 2.1.0 on the second PC: it started, its
7 meetings were there and the engine was ready. Nothing was recorded with it. The texts for
the submission, with "What's new", are in `app/store/listing/texts.md`.

## Still needed

1. **Done on 28 December 2026:** the owner registered (personal account) and
   reserved the name "nottee" (Store ID 9MX8C4Q7RPVR). The values are in
   `app/store/identity.json`; a test checks them against each other.
2. **Done:** `app/store/parts.json` names the official Node.js and Python with
   their checksums; both licences are in the package.
3. The app's privacy policy (`docs/guide/privacy.html#app-policy`) is
   online. **Done.**
4. **Done:** `app/store/listing/` has the texts and pictures.
5. A real call, before the owner presses "Publish now".
