; The nottee installer (Inno Setup 6). Built by app\build-installer.cmd, which
; makes deps.generated.iss from dependencies.json and passes the version:
;   ISCC /DAppVersion=<x.y.z> /DAppBuild=<number> nottee.iss
; The build number is in the properties of the installer's file ("Product version").
;
; What it installs: the Windows app, the hub, the MCP server, the two browser
; extensions, the engine's source and its setup script.
; It brings no Node.js of its own. Its page "Programs nottee needs" shows
; which of Node.js, Python 3.11, the WebView2 runtime, the Visual C++
; libraries and the NVIDIA driver are on the PC, and downloads and installs
; what the person ticks (see dependencies.json and the [Code] section).
; /DEPS=none, /DEPS=required or /DEPS=all decides the same on the command
; line; a silent install without it installs none of them.
; /HOME=<folder> names the folder for the meetings (otherwise asked on a page).
; What it never installs or removes: the owner's meetings and settings. Those
; live in a folder of their own (asked for on a page of this installer), whose
; place is written to "nottee.home" in the program folder.
;
; Its first box asks whether to install for the current user only (no
; administrator rights, the default) or for all users of the PC. "All users"
; makes Windows ask for administrator rights and installs into Program Files.
; On the command line: /CURRENTUSER or /ALLUSERS. A silent install without
; either is for the current user. An update keeps the choice of the install
; it finds, without asking.
; /DTestBuild makes a copy under another name and id, for trying an install
; without touching a real one. It leaves the file "nottee.runname" next to
; nottee.exe, which makes that copy's "Start at login" use the entry name
; "nottee test" and never the real "nottee" (see app\Autostart.cs).
; A test copy also takes /DEPSFAKE=<ini file> and /DEPSDRY=<report file>
; (see InitDeps).

#ifndef AppVersion
  #define AppVersion "0.0.0"
#endif
#ifndef AppBuild
  #error Give the build its number: scripts\build-number.js makes it
#endif
#ifdef TestBuild
  #define AppName "nottee test"
  #define AppId "{{7C0E4D0B-6E0B-4B66-9C55-1E0B7B3C9A02}"
  #define SetupName "nottee-test-setup"
#else
  #define AppName "nottee"
  #define AppId "{{B6C1B1E4-3A57-4E6F-9D0C-52A7C3E1F8A1}"
  #define SetupName "nottee-setup-" + AppVersion
#endif
#define Repo "..\.."

[Setup]
AppId={#AppId}
AppName={#AppName}
AppVersion={#AppVersion}
AppVerName={#AppName} {#AppVersion}
VersionInfoVersion={#AppVersion}
VersionInfoProductTextVersion={#AppVersion} build {#AppBuild}
VersionInfoDescription={#AppName} setup
DefaultDirName={autopf}\{#AppName}
DefaultGroupName={#AppName}
DisableProgramGroupPage=yes
AllowNoIcons=yes
PrivilegesRequired=lowest
PrivilegesRequiredOverridesAllowed=dialog commandline
UsePreviousPrivileges=yes
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
MinVersion=10.0.17763
AppMutex=nottee-app-running,Global\nottee-app-running
CloseApplications=no
SetupIconFile=..\nottee.ico
UninstallDisplayIcon={app}\app\nottee.exe
UninstallDisplayName={#AppName}
WizardStyle=modern
Compression=lzma2/max
SolidCompression=yes
OutputDir=out
OutputBaseFilename={#SetupName}

[Languages]
Name: "english"; MessagesFile: "compiler:Default.isl"

[Tasks]
Name: "desktopicon"; Description: "Put a shortcut on the desktop"; Flags: unchecked

[Dirs]
; An install made with administrator rights (for all users, or for one user
; into a protected folder) lies where a program without those rights cannot
; write, and nobody may: a folder every account can write to would let one
; account plant code that runs as the next. The engine's setup, which nottee
; starts without administrator rights, therefore builds the Python
; environment in the user's own profile; the file "per-user" in this folder
; (written in CurStepChanged) tells the hub and setup.cmd so. Versions up to
; 1.3.7 opened this folder to all users instead; this line takes that back.
; An ordinary per-user install keeps the environment in engine\.venv.
Name: "{app}\engine"; Permissions: users-readexec; Check: IsAdmin

[InstallDelete]
; Program files of an older version, so a file that no longer exists does not
; stay behind. The engine's Python environment (engine\.venv) is kept.
Type: filesandordirs; Name: "{app}\app"
Type: filesandordirs; Name: "{app}\server"
Type: filesandordirs; Name: "{app}\mcp"
Type: filesandordirs; Name: "{app}\extension"
Type: filesandordirs; Name: "{app}\connector"
Type: filesandordirs; Name: "{app}\engine\nottee_engine"
; Earlier versions brought a Node.js of their own. nottee now uses the one of
; the PC, so that copy goes.
Type: filesandordirs; Name: "{app}\runtime"
; What versions up to 1.3.7 built inside the shared folder (see [Dirs]).
Type: filesandordirs; Name: "{app}\engine\.venv"; Check: IsAdmin
Type: filesandordirs; Name: "{app}\engine\.wheels"; Check: IsAdmin
Type: files; Name: "{app}\engine\setup.unfinished"; Check: IsAdmin

[Files]
Source: "..\dist\*"; DestDir: "{app}\app"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "{#Repo}\server\*"; DestDir: "{app}\server"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "{#Repo}\mcp\*"; DestDir: "{app}\mcp"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "{#Repo}\connector\*"; DestDir: "{app}\connector"; Flags: ignoreversion
Source: "{#Repo}\extension\chromium\*"; DestDir: "{app}\extension\chromium"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "{#Repo}\extension\firefox\*"; DestDir: "{app}\extension\firefox"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "{#Repo}\engine\nottee_engine\*"; DestDir: "{app}\engine\nottee_engine"; Excludes: "__pycache__\*,*.pyc"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "{#Repo}\engine\setup.cmd"; DestDir: "{app}\engine"; Flags: ignoreversion
Source: "{#Repo}\engine\preflight.cmd"; DestDir: "{app}\engine"; Flags: ignoreversion
Source: "{#Repo}\engine\preflight.py"; DestDir: "{app}\engine"; Flags: ignoreversion
Source: "{#Repo}\engine\fetch_wheels.py"; DestDir: "{app}\engine"; Flags: ignoreversion
Source: "{#Repo}\engine\requirements.txt"; DestDir: "{app}\engine"; Flags: ignoreversion
Source: "{#Repo}\engine\requirements-gpu.txt"; DestDir: "{app}\engine"; Flags: ignoreversion
Source: "{#Repo}\engine\requirements-tools.txt"; DestDir: "{app}\engine"; Flags: ignoreversion
Source: "{#Repo}\package.json"; DestDir: "{app}"; Flags: ignoreversion
Source: "{#Repo}\dependencies.json"; DestDir: "{app}"; Flags: ignoreversion
Source: "{#Repo}\README.md"; DestDir: "{app}"; Flags: ignoreversion
Source: "{#Repo}\LICENSE"; DestDir: "{app}"; Flags: ignoreversion

[Registry]
; Where the browsers find nottee's connector (native messaging), so that the
; extension is connected with one click in nottee and no code. The browser
; starts it for nottee's own extension only: the ids are in the two .json
; files. This installs no extension and sets no policy. HKA is this user's
; part of the registry, or the PC's in an install for all users. Edge would
; look in Chrome's place too, but stops at its own when there is one.
; The test copy uses a name no extension asks for, so it can never take the
; place of the real entry; it only tries the writing and the removing.
#ifdef TestBuild
  #define ConnectorName "in.nikz.nottee_test"
#else
  #define ConnectorName "in.nikz.nottee"
#endif
Root: HKA; Subkey: "Software\Google\Chrome\NativeMessagingHosts\{#ConnectorName}"; ValueType: string; ValueData: "{app}\connector\chromium.json"; Flags: uninsdeletekey
Root: HKA; Subkey: "Software\Microsoft\Edge\NativeMessagingHosts\{#ConnectorName}"; ValueType: string; ValueData: "{app}\connector\chromium.json"; Flags: uninsdeletekey
Root: HKA; Subkey: "Software\Mozilla\NativeMessagingHosts\{#ConnectorName}"; ValueType: string; ValueData: "{app}\connector\firefox.json"; Flags: uninsdeletekey

[Icons]
Name: "{group}\{#AppName}"; Filename: "{app}\app\nottee.exe"; WorkingDir: "{app}"
Name: "{group}\Set up recording"; Filename: "{app}\engine\setup.cmd"; WorkingDir: "{app}\engine"; Comment: "Installs the Python packages and models that recording needs"
Name: "{group}\Remove {#AppName}"; Filename: "{uninstallexe}"
Name: "{autodesktop}\{#AppName}"; Filename: "{app}\app\nottee.exe"; WorkingDir: "{app}"; Tasks: desktopicon

[Run]
; Started through Explorer, so nottee runs as the ordinary user also when
; this installer itself was started with administrator rights. nottee must
; never run elevated: its hub, its engine and the files they write would be.
Filename: "{win}\explorer.exe"; Parameters: """{app}\app\nottee.exe"""; Description: "Start {#AppName}"; Flags: nowait postinstall skipifsilent

[UninstallDelete]
; Things made after the install that are part of the program, not the
; owner's data: the place of the data folder, and the engine's Python
; environment with its compiled files.
Type: files; Name: "{app}\nottee.home"
#ifdef TestBuild
Type: files; Name: "{app}\app\nottee.runname"
#endif
Type: filesandordirs; Name: "{app}\engine\.venv"
Type: files; Name: "{app}\engine\per-user"
; The environment of the user who removes nottee. Other users' own
; environments stay in their profiles.
Type: filesandordirs; Name: "{localappdata}\{#AppName}\engine"
Type: files; Name: "{app}\engine\setup.unfinished"
Type: filesandordirs; Name: "{app}\engine\.wheels"
Type: filesandordirs; Name: "{app}\engine\__pycache__"
Type: filesandordirs; Name: "{app}\engine\nottee_engine\__pycache__"

[Code]
var
  HomePage: TInputDirWizardPage;

{ ---------------------------------------------------------------------------
  Programs nottee needs. The table (what, lowest version, recommended version,
  address, checksum) comes from dependencies.json in the repository, through
  deps.generated.iss. The page shows what is on this PC and lets the person
  tick what to install or update. Nothing is downloaded without a tick. A
  silent install installs none of them unless /DEPS=required or /DEPS=all is
  given, and stops when a program nottee cannot run without is missing.
  --------------------------------------------------------------------------- }
const
  daNone = 0;        { there and new enough }
  daInstall = 1;     { not there, can be installed }
  daMustUpdate = 2;  { there but below the lowest version that works }
  daUpdate = 3;      { works; a newer version of the same line is recommended }
  daMove = 4;        { works; its line is no longer supported by its maker }
  daInfo = 5;        { missing or too old, and nottee cannot install it }

type
  TDep = record
    Id, Name, UsedFor, Minimum, Site, Installs, RunParams, Signer: String;
    Required, IsMsi: Boolean;
    Found, Managed: Boolean;
    FoundVersion, FoundPath: String;
    Action, Offer, ListIndex: Integer;
    Wanted: Boolean;
    Outcome: String;
  end;
  TOffer = record
    Dep, Line, Megabytes: Integer;
    IsDefault: Boolean;
    Version, Status, Url, Sha256, FileName: String;
  end;

var
  Deps: array of TDep;
  Offers: array of TOffer;
  DepsPage: TWizardPage;
  DepsList: TNewCheckListBox;
  DepsMemo: TNewMemo;
  DepsDownload: TDownloadWizardPage;
  DepsProgress: TOutputProgressWizardPage;
  DepsFake, DepsDry: String;

#include "deps.generated.iss"

function CleanVersion(const S: String): String;
var
  I: Integer;
  T: String;
begin
  T := Trim(S);
  if (T <> '') and ((T[1] = 'v') or (T[1] = 'V')) then Delete(T, 1, 1);
  Result := '';
  for I := 1 to Length(T) do
    if ((T[I] >= '0') and (T[I] <= '9')) or (T[I] = '.') then Result := Result + T[I]
    else break;
end;

{ True when A is a version below B. An A that cannot be read is not "below". }
function VersionBelow(const A, B: String): Boolean;
var
  X, Y: Int64;
begin
  Result := False;
  if (CleanVersion(B) = '') or (CleanVersion(A) = '') then exit;
  if not StrToVersion(CleanVersion(A), X) then exit;
  if not StrToVersion(CleanVersion(B), Y) then exit;
  Result := ComparePackedVersion(X, Y) < 0;
end;

function VersionLine(const S: String): Integer;
var
  T: String;
begin
  T := CleanVersion(S);
  if Pos('.', T) > 0 then T := Copy(T, 1, Pos('.', T) - 1);
  Result := StrToIntDef(T, 0);
end;

function FirstLineOf(const Filename, Params: String): String;
var
  Code: Integer;
  Output: TExecOutput;
begin
  Result := '';
  try
    if ExecAndCaptureOutput(Filename, Params, '', SW_HIDE, ewWaitUntilTerminated, Code, Output) and (Code = 0)
      and (GetArrayLength(Output.StdOut) > 0) then Result := Trim(Output.StdOut[0]);
  except
    Result := '';
  end;
end;

function RegText(const Root: Integer; const Key, Name: String): String;
begin
  if not RegQueryStringValue(Root, Key, Name, Result) then Result := '';
end;

procedure DetectDep(const I: Integer);
var
  Dir, Fake: String;
  Installed: Cardinal;
begin
  Deps[I].Found := False;
  Deps[I].Managed := True;
  Deps[I].FoundVersion := '';
  Deps[I].FoundPath := '';
  if DepsFake <> '' then
  begin
    { a test: what is "on the PC" comes from a file }
    Fake := GetIniString('found', Deps[I].Id, '?', DepsFake);
    if Fake <> '?' then
    begin
      Deps[I].Found := Fake <> '';
      Deps[I].FoundVersion := Fake;
      Deps[I].Managed := GetIniString('unmanaged', Deps[I].Id, '', DepsFake) = '';
      exit;
    end;
  end;
  if Deps[I].Id = 'node' then
  begin
    { put there by the Node.js installer }
    Dir := RegText(HKLM64, 'SOFTWARE\Node.js', 'InstallPath');
    if (Dir <> '') and FileExists(AddBackslash(Dir) + 'node.exe') then
    begin
      Deps[I].FoundPath := AddBackslash(Dir) + 'node.exe';
      Deps[I].FoundVersion := RegText(HKLM64, 'SOFTWARE\Node.js', 'Version');
    end
    else
    begin
      { or by something else (nvm, a zip): nottee uses it, and never changes it }
      Deps[I].FoundPath := FileSearch('node.exe', GetEnv('PATH'));
      Deps[I].Managed := False;
    end;
    if (Deps[I].FoundPath <> '') and (CleanVersion(Deps[I].FoundVersion) = '') then
      Deps[I].FoundVersion := FirstLineOf(Deps[I].FoundPath, '--version');
    Deps[I].FoundVersion := CleanVersion(Deps[I].FoundVersion);
    Deps[I].Found := (Deps[I].FoundPath <> '') and (Deps[I].FoundVersion <> '');
  end
  else if Deps[I].Id = 'python' then
  begin
    Deps[I].FoundPath := RegText(HKCU, 'SOFTWARE\Python\PythonCore\3.11\InstallPath', 'ExecutablePath');
    Deps[I].FoundVersion := RegText(HKCU, 'SOFTWARE\Python\PythonCore\3.11', 'Version');
    if (Deps[I].FoundPath = '') or not FileExists(Deps[I].FoundPath) then
    begin
      Deps[I].FoundPath := RegText(HKLM64, 'SOFTWARE\Python\PythonCore\3.11\InstallPath', 'ExecutablePath');
      Deps[I].FoundVersion := RegText(HKLM64, 'SOFTWARE\Python\PythonCore\3.11', 'Version');
    end;
    Deps[I].Found := (Deps[I].FoundPath <> '') and FileExists(Deps[I].FoundPath);
    if Deps[I].Found and (CleanVersion(Deps[I].FoundVersion) = '') then Deps[I].FoundVersion := '3.11';
    Deps[I].FoundVersion := CleanVersion(Deps[I].FoundVersion);
  end
  else if Deps[I].Id = 'webview2' then
  begin
    Deps[I].FoundVersion := RegText(HKLM32, 'SOFTWARE\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}', 'pv');
    if CleanVersion(Deps[I].FoundVersion) = '' then
      Deps[I].FoundVersion := RegText(HKCU, 'SOFTWARE\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}', 'pv');
    if CleanVersion(Deps[I].FoundVersion) = '' then
      Deps[I].FoundVersion := RegText(HKLM64, 'SOFTWARE\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}', 'pv');
    Deps[I].FoundVersion := CleanVersion(Deps[I].FoundVersion);
    Deps[I].Found := (Deps[I].FoundVersion <> '') and (Deps[I].FoundVersion <> '0.0.0.0');
  end
  else if Deps[I].Id = 'vcredist' then
  begin
    if RegQueryDWordValue(HKLM64, 'SOFTWARE\Microsoft\VisualStudio\14.0\VC\Runtimes\x64', 'Installed', Installed) and (Installed = 1) then
      Deps[I].FoundVersion := RegText(HKLM64, 'SOFTWARE\Microsoft\VisualStudio\14.0\VC\Runtimes\x64', 'Version')
    else if RegQueryDWordValue(HKLM32, 'SOFTWARE\Microsoft\VisualStudio\14.0\VC\Runtimes\x64', 'Installed', Installed) and (Installed = 1) then
      Deps[I].FoundVersion := RegText(HKLM32, 'SOFTWARE\Microsoft\VisualStudio\14.0\VC\Runtimes\x64', 'Version');
    Deps[I].FoundVersion := CleanVersion(Deps[I].FoundVersion);
    Deps[I].Found := Deps[I].FoundVersion <> '';
  end
  else if Deps[I].Id = 'nvidia' then
  begin
    Deps[I].FoundPath := ExpandConstant('{sys}\nvidia-smi.exe');
    if FileExists(Deps[I].FoundPath) then
      Deps[I].FoundVersion := CleanVersion(FirstLineOf(Deps[I].FoundPath, '--query-gpu=driver_version --format=csv,noheader'));
    Deps[I].Found := Deps[I].FoundVersion <> '';
  end;
end;

function OfferFor(const I, Line: Integer; const OrDefault: Boolean): Integer;
var
  K: Integer;
begin
  Result := -1;
  for K := 0 to GetArrayLength(Offers) - 1 do
    if (Offers[K].Dep = I) and (Offers[K].Line = Line) then Result := K;
  if (Result < 0) and OrDefault then
    for K := 0 to GetArrayLength(Offers) - 1 do
      if (Offers[K].Dep = I) and Offers[K].IsDefault then Result := K;
end;

function OfferCount(const I: Integer): Integer;
var
  K: Integer;
begin
  Result := 0;
  for K := 0 to GetArrayLength(Offers) - 1 do
    if Offers[K].Dep = I then Result := Result + 1;
end;

{ What can be done about one program, from what was found. }
procedure DecideDep(const I: Integer);
var
  K: Integer;
begin
  Deps[I].Action := daNone;
  Deps[I].Offer := -1;
  if not Deps[I].Found then
  begin
    Deps[I].Offer := OfferFor(I, -1, True);
    if Deps[I].Offer >= 0 then Deps[I].Action := daInstall else Deps[I].Action := daInfo;
  end
  else if VersionBelow(Deps[I].FoundVersion, Deps[I].Minimum) then
  begin
    Deps[I].Offer := OfferFor(I, -1, True);
    if (Deps[I].Offer >= 0) and Deps[I].Managed then Deps[I].Action := daMustUpdate else Deps[I].Action := daInfo;
  end
  else if Deps[I].Managed then
  begin
    K := OfferFor(I, VersionLine(Deps[I].FoundVersion), OfferCount(I) = 1);
    if K >= 0 then
    begin
      if (Offers[K].Version <> '') and VersionBelow(Deps[I].FoundVersion, Offers[K].Version) then
      begin
        Deps[I].Offer := K;
        Deps[I].Action := daUpdate;
      end;
    end
    else
    begin
      { its line is not one of those offered: an older line gets the offer of the default one }
      K := OfferFor(I, -1, True);
      if (K >= 0) and (VersionLine(Deps[I].FoundVersion) < Offers[K].Line) then
      begin
        Deps[I].Offer := K;
        Deps[I].Action := daMove;
      end;
    end;
  end;
  Deps[I].Wanted := (Deps[I].Action = daInstall) or (Deps[I].Action = daMustUpdate) or (Deps[I].Action = daUpdate);
end;

function DepUsable(const I: Integer): Boolean;
begin
  Result := Deps[I].Found and not VersionBelow(Deps[I].FoundVersion, Deps[I].Minimum);
end;

function DepCaption(const I: Integer): String;
var
  Target: String;
begin
  Target := '';
  if Deps[I].Offer >= 0 then Target := Offers[Deps[I].Offer].Version;
  case Deps[I].Action of
    daInstall:
      if Deps[I].Required then Result := 'Install ' + Deps[I].Name + ' ' + Target + ' (nottee does not run without it)'
      else Result := 'Install ' + Deps[I].Name + ' ' + Target;
    daMustUpdate: Result := 'Update ' + Deps[I].Name + ' from ' + Deps[I].FoundVersion + ' to ' + Target + ' (' + Deps[I].FoundVersion + ' is too old)';
    daUpdate: Result := 'Update ' + Deps[I].Name + ' from ' + Deps[I].FoundVersion + ' to ' + Target + ' (recommended)';
    daMove: Result := 'Replace ' + Deps[I].Name + ' ' + Deps[I].FoundVersion + ' by ' + Target + ' (its maker no longer supports ' + IntToStr(VersionLine(Deps[I].FoundVersion)) + ')';
    daInfo:
      if not Deps[I].Found then Result := Deps[I].Name + ': not found'
      else Result := Deps[I].Name + ' ' + Deps[I].FoundVersion + ': too old, needs ' + Deps[I].Minimum + ' or newer';
  else
    Result := Deps[I].Name + ' ' + Deps[I].FoundVersion + ': nothing to do';
  end;
  Result := Trim(Result);
end;

function DepDetails(const I: Integer): String;
var
  K: Integer;
  NL: String;
begin
  NL := #13#10;
  Result := Deps[I].Name + NL + '  ' + Deps[I].UsedFor + NL;
  if not Deps[I].Found then Result := Result + '  On this PC: not found.' + NL
  else if Deps[I].FoundPath <> '' then Result := Result + '  On this PC: version ' + Deps[I].FoundVersion + ' (' + Deps[I].FoundPath + ').' + NL
  else Result := Result + '  On this PC: version ' + Deps[I].FoundVersion + '.' + NL;
  if Deps[I].Found and not Deps[I].Managed then
    Result := Result + '  It was not put there by its own installer, so nottee uses it as it is and does not change it.' + NL;
  if Deps[I].Minimum <> '' then Result := Result + '  Lowest version that works: ' + Deps[I].Minimum + '.' + NL
  else Result := Result + '  Any version works.' + NL;
  K := Deps[I].Offer;
  if K < 0 then K := OfferFor(I, VersionLine(Deps[I].FoundVersion), True);
  if K >= 0 then
  begin
    if Offers[K].Version <> '' then Result := Result + '  Recommended: ' + Offers[K].Version + '. ' + Offers[K].Status + '.' + NL;
    if Deps[I].Offer >= 0 then
    begin
      Result := Result + '  Download: ' + Offers[K].Url + ' (about ' + IntToStr(Offers[K].Megabytes) + ' MB)' + NL;
      if Offers[K].Sha256 <> '' then Result := Result + '  Checked against the SHA-256 its maker publishes: ' + Offers[K].Sha256 + NL
      else Result := Result + '  No fixed checksum: this address always gives the newest version. It is run only when it carries a valid signature of ' + Deps[I].Signer + '.' + NL;
      Result := Result + '  ' + Deps[I].Installs + NL;
    end;
  end
  else if Deps[I].Action = daInfo then
    Result := Result + '  ' + Deps[I].Installs + ' ' + Deps[I].Site + NL;
end;

procedure BuildDepsPage(const AfterID: Integer);
var
  I: Integer;
  Intro: TNewStaticText;
  Sub, Details: String;
  CanTick: Boolean;
begin
  DepsPage := CreateCustomPage(AfterID, 'Programs nottee needs',
    'What is on this PC, and what can be installed or updated for you.');
  Intro := TNewStaticText.Create(DepsPage);
  Intro.Parent := DepsPage.Surface;
  Intro.AutoSize := False;
  Intro.WordWrap := True;
  Intro.SetBounds(0, 0, DepsPage.SurfaceWidth, ScaleY(44));
  Intro.Caption := 'Ticked programs are downloaded from their makers'' own sites and installed when you press Install. ' +
    'Untick what you do not want. Windows may ask for permission. The full list, with every address and checksum, is in dependencies.json.';
  DepsList := TNewCheckListBox.Create(DepsPage);
  DepsList.Parent := DepsPage.Surface;
  DepsList.SetBounds(0, ScaleY(48), DepsPage.SurfaceWidth, ScaleY(96));
  DepsMemo := TNewMemo.Create(DepsPage);
  DepsMemo.Parent := DepsPage.Surface;
  DepsMemo.SetBounds(0, ScaleY(150), DepsPage.SurfaceWidth, DepsPage.SurfaceHeight - ScaleY(150));
  DepsMemo.ReadOnly := True;
  DepsMemo.ScrollBars := ssVertical;
  DepsMemo.WordWrap := True;
  Details := '';
  for I := 0 to GetArrayLength(Deps) - 1 do
  begin
    Sub := '';
    if (Deps[I].Offer >= 0) and (Deps[I].Action <> daNone) then Sub := IntToStr(Offers[Deps[I].Offer].Megabytes) + ' MB';
    { a program nottee cannot run without stays ticked }
    CanTick := (Deps[I].Action = daUpdate) or (Deps[I].Action = daMove) or
      (((Deps[I].Action = daInstall) or (Deps[I].Action = daMustUpdate)) and not Deps[I].Required);
    Deps[I].ListIndex := DepsList.AddCheckBox(DepCaption(I), Sub, 0, Deps[I].Wanted, CanTick, False, False, nil);
    if Details <> '' then Details := Details + #13#10;
    Details := Details + DepDetails(I);
  end;
  DepsMemo.Text := Details;
end;

{ The ticks of the page, or what /DEPS= says. }
procedure ReadDepsChoice;
var
  I: Integer;
  Param: String;
  Fixable: Boolean;
begin
  Param := Lowercase(ExpandConstant('{param:DEPS|}'));
  if (Param = '') and WizardSilent then Param := 'none';
  for I := 0 to GetArrayLength(Deps) - 1 do
  begin
    Fixable := (Deps[I].Action = daInstall) or (Deps[I].Action = daMustUpdate);
    if Param = 'none' then Deps[I].Wanted := False
    else if Param = 'required' then Deps[I].Wanted := Fixable and Deps[I].Required
    else if Param = 'all' then Deps[I].Wanted := Fixable or (Deps[I].Action = daUpdate)
    else if DepsList <> nil then Deps[I].Wanted := (Deps[I].Offer >= 0) and (Deps[I].Action <> daNone) and DepsList.Checked[Deps[I].ListIndex];
  end;
end;

function DepsSummary(const NewLine, Space: String): String;
var
  I: Integer;
begin
  Result := '';
  ReadDepsChoice;
  for I := 0 to GetArrayLength(Deps) - 1 do
    if Deps[I].Wanted then Result := Result + Space + DepCaption(I) + NewLine;
  if Result <> '' then Result := 'Programs to download and install first:' + NewLine + Result;
end;

procedure WriteDepsReport;
var
  I: Integer;
  Version: String;
  Lines: TArrayOfString;
begin
  if DepsDry = '' then exit;
  SetArrayLength(Lines, GetArrayLength(Deps));
  for I := 0 to GetArrayLength(Deps) - 1 do
  begin
    Version := '';
    if Deps[I].Offer >= 0 then Version := Offers[Deps[I].Offer].Version;
    Lines[I] := Deps[I].Id + '|found=' + Deps[I].FoundVersion + '|action=' + IntToStr(Deps[I].Action) +
      '|wanted=' + IntToStr(Ord(Deps[I].Wanted)) + '|offer=' + Version + '|' + Deps[I].Outcome;
  end;
  SaveStringsToFile(DepsDry, Lines, False);
end;

{ A download without a fixed checksum is run only when Windows confirms that
  it carries a valid signature of the company the list names. }
function SignedBy(const Path, Signer: String): Boolean;
var
  Command, Answer: String;
begin
  Command := '$s = Get-AuthenticodeSignature -LiteralPath ''' + Path + '''; ' +
    'if ($s.Status -eq ''Valid'' -and $s.SignerCertificate.Subject -match ''(^|, )O=' + Signer + '(,|$)'') { ''SIGNED'' } else { ''NOT '' + $s.Status }';
  Answer := FirstLineOf(ExpandConstant('{sys}\WindowsPowerShell\v1.0\powershell.exe'),
    '-NoProfile -NonInteractive -Command "' + Command + '"');
  Log('Signature of ' + ExtractFileName(Path) + ': ' + Answer);
  Result := Answer = 'SIGNED';
end;

function RunOneDep(const I: Integer; var NeedsRestart: Boolean): Boolean;
var
  K, Code: Integer;
  Path, Params: String;
  Started: Boolean;
begin
  K := Deps[I].Offer;
  Path := ExpandConstant('{tmp}\') + Offers[K].FileName;
  Params := Deps[I].RunParams;
  if (Deps[I].Id = 'python') and IsAdminInstallMode then
  begin
    StringChangeEx(Params, 'InstallAllUsers=0', 'InstallAllUsers=1', True);
    StringChangeEx(Params, 'InstallLauncherAllUsers=0', 'InstallLauncherAllUsers=1', True);
  end;
  if (Offers[K].Sha256 = '') and not SignedBy(Path, Deps[I].Signer) then
  begin
    DeleteFile(Path);
    Deps[I].Outcome := 'the downloaded file carries no valid signature of ' + Deps[I].Signer + ' and was not run';
    Result := False;
    exit;
  end;
  if DepsDry <> '' then
  begin
    { a test: everything but the installation itself }
    Deps[I].Outcome := 'would run: ' + ExtractFileName(Path) + ' ' + Params + '|downloaded=' + IntToStr(Ord(FileExists(Path)));
    Result := True;
    exit;
  end;
  Code := -1;
  if Deps[I].IsMsi then
    Started := Exec(ExpandConstant('{sys}\msiexec.exe'), '/i "' + Path + '" ' + Params, '', SW_SHOW, ewWaitUntilTerminated, Code)
  else
    Started := ShellExec('', Path, Params, '', SW_SHOW, ewWaitUntilTerminated, Code);
  { 3010: done, Windows wants a restart. 1638: a newer version is already there. }
  Result := Started and ((Code = 0) or (Code = 3010) or (Code = 1638));
  if Started and (Code = 3010) then NeedsRestart := True;
  if Result then
  begin
    DetectDep(I);
    Deps[I].Outcome := 'installed';
    Log(Deps[I].Name + ': installed, now ' + Deps[I].FoundVersion);
  end
  else if Started and (Code = 1602) then Deps[I].Outcome := 'was cancelled'
  else if Started then Deps[I].Outcome := 'its installer ended with code ' + IntToStr(Code)
  else Deps[I].Outcome := 'its installer could not be started: ' + SysErrorMessage(Code);
end;

{ Downloads and installs what was ticked. '' when nottee can be installed. }
function InstallDeps(var NeedsRestart: Boolean): String;
var
  I, Count, Done: Integer;
  Problem, Failed, Missing: String;
  DownloadFailed: Boolean;
  NeedOne: Boolean;
begin
  Result := '';
  ReadDepsChoice;
  Count := 0;
  NeedOne := False;
  for I := 0 to GetArrayLength(Deps) - 1 do
    if Deps[I].Wanted then
    begin
      Count := Count + 1;
      if Deps[I].Required then NeedOne := True;
    end;
  Problem := '';
  DownloadFailed := False;
  if Count > 0 then
  begin
    DepsDownload.Clear;
    for I := 0 to GetArrayLength(Deps) - 1 do
      if Deps[I].Wanted then
        DepsDownload.Add(Offers[Deps[I].Offer].Url, Offers[Deps[I].Offer].FileName, Offers[Deps[I].Offer].Sha256);
    DepsDownload.Show;
    try
      try
        DepsDownload.Download;
      except
        if DepsDownload.AbortedByUser then Problem := 'The download was cancelled.'
        else Problem := AddPeriod(DepsDownload.LastBaseNameOrUrl + ': ' + GetExceptionMessage);
      end;
    finally
      DepsDownload.Hide;
    end;
    if Problem <> '' then
    begin
      Log('Programs: ' + Problem);
      DownloadFailed := True;
      for I := 0 to GetArrayLength(Deps) - 1 do
        if Deps[I].Wanted then Deps[I].Outcome := 'not downloaded';
      if not NeedOne then
        SuppressibleMsgBox('The programs you ticked could not be downloaded, so they were not installed:' + #13#10 + #13#10 +
          Problem + #13#10 + #13#10 + 'nottee itself is installed now. Run this installer again later to add them.',
          mbInformation, MB_OK, IDOK);
    end
    else
    begin
      Failed := '';
      Done := 0;
      DepsProgress.SetProgress(0, Count);
      DepsProgress.Show;
      try
        for I := 0 to GetArrayLength(Deps) - 1 do
          if Deps[I].Wanted then
          begin
            DepsProgress.SetText('Installing ' + Deps[I].Name + ' ' + Offers[Deps[I].Offer].Version + ' ...',
              'Its own window shows how far it is. Windows may ask for permission.');
            if not RunOneDep(I, NeedsRestart) then
              Failed := Failed + Deps[I].Name + ': ' + Deps[I].Outcome + '.' + #13#10;
            Done := Done + 1;
            DepsProgress.SetProgress(Done, Count);
          end;
      finally
        DepsProgress.Hide;
      end;
      if Failed <> '' then Log('Programs not installed: ' + Failed);
      Problem := Failed;
    end;
  end;
  WriteDepsReport;
  if DepsDry <> '' then exit;
  { nottee cannot run without these }
  Missing := '';
  for I := 0 to GetArrayLength(Deps) - 1 do
    if Deps[I].Required and not DepUsable(I) then
    begin
      if Deps[I].Found then Missing := Missing + Deps[I].Name + ' ' + Deps[I].FoundVersion + ' is too old: ' + Deps[I].Minimum + ' or newer is needed.'
      else Missing := Missing + Deps[I].Name + ' is not on this PC.';
      Missing := Missing + ' Get it from ' + Deps[I].Site + #13#10;
    end;
  if Missing <> '' then
  begin
    Result := 'nottee cannot run yet:' + #13#10 + #13#10 + Missing;
    if Problem <> '' then Result := Result + #13#10 + Problem;
    Result := Result + #13#10 + 'Nothing of nottee was installed. Install the program named above, or start this installer again and leave it ticked.';
  end
  else if (Problem <> '') and (Count > 0) and (not NeedOne) and (not DownloadFailed) then
    SuppressibleMsgBox('Not everything you ticked was installed:' + #13#10 + #13#10 + Problem + #13#10 +
      'nottee itself is installed now. Run this installer again later to add what is missing.', mbInformation, MB_OK, IDOK);
end;

procedure InitDeps(const AfterID: Integer);
var
  I: Integer;
begin
  DepsFake := '';
  DepsDry := '';
#ifdef TestBuild
  DepsFake := ExpandConstant('{param:DEPSFAKE|}');
  DepsDry := ExpandConstant('{param:DEPSDRY|}');
#endif
  FillDeps;
  for I := 0 to GetArrayLength(Deps) - 1 do
  begin
    DetectDep(I);
    DecideDep(I);
  end;
  BuildDepsPage(AfterID);
  DepsDownload := CreateDownloadPage('Downloading the programs nottee needs', 'From their makers'' own sites. Each file is checked before it is used.', nil);
  DepsDownload.ShowBaseNameInsteadOfUrl := True;
  DepsProgress := CreateOutputProgressPage('Installing the programs nottee needs', 'One after the other.');
end;


function MarkerFile(const Dir: String): String;
begin
  Result := AddBackslash(Dir) + 'nottee.home';
end;

{ True for a full Windows path: a drive letter, a colon and a slash or
  backslash, or \\server\share. }
function IsFullPath(const S: String): Boolean;
var
  I, Slash: Integer;
begin
  Result := False;
  for I := 1 to Length(S) do
    if Ord(S[I]) < 32 then exit;
  if Length(S) >= 3 then
    if (((S[1] >= 'A') and (S[1] <= 'Z')) or ((S[1] >= 'a') and (S[1] <= 'z'))) and (S[2] = ':') and ((S[3] = '\') or (S[3] = '/')) then
    begin
      Result := True;
      exit;
    end;
  if (Length(S) >= 5) and (S[1] = '\') and (S[2] = '\') and (S[3] <> '\') and (S[3] <> '/') and (S[3] <> '?') and (S[3] <> '.') then
  begin
    Slash := 0;
    for I := 4 to Length(S) do
      if (S[I] = '\') or (S[I] = '/') then
      begin
        Slash := I;
        break;
      end;
    Result := (Slash > 0) and (S[Slash] = '\') and (Slash < Length(S)) and (S[Slash + 1] <> '\') and (S[Slash + 1] <> '/');
  end;
end;

{ The data folder an earlier install in Dir wrote down, or '' .
  Read by the same rule as the app, the hub and the engine (it is written
  out in app\Paths.cs): the file is UTF-8, whatever the code page of this
  Windows is; the first line that is not empty counts; it must be a full
  path. Anything else is as if there were no file. }
function MultiByteToWideChar(CodePage: Cardinal; Flags: Cardinal; const Source: AnsiString; SourceBytes: Integer; Target: String; TargetChars: Integer): Integer;
  external 'MultiByteToWideChar@kernel32.dll stdcall';

{ UTF-8 bytes as text, by Windows itself and whatever the code page of this
  PC is; '' when the bytes are not valid UTF-8 (flag 8 = fail on those). }
function Utf8ToText(const Raw: AnsiString): String;
var
  Count: Integer;
begin
  Result := '';
  if Raw = '' then exit;
  Count := MultiByteToWideChar(65001, 8, Raw, Length(Raw), Result, 0);
  if Count <= 0 then exit;
  SetLength(Result, Count);
  if MultiByteToWideChar(65001, 8, Raw, Length(Raw), Result, Count) <> Count then Result := '';
end;

function StoredHome(const Dir: String): String;
var
  Raw: AnsiString;
  Text, Line: String;
  At: Integer;
begin
  Result := '';
  if not LoadStringFromFile(MarkerFile(Dir), Raw) then exit;
  if (Length(Raw) >= 3) and (Ord(Raw[1]) = $EF) and (Ord(Raw[2]) = $BB) and (Ord(Raw[3]) = $BF) then
    Delete(Raw, 1, 3);
  if Raw = '' then exit;
  { strict: bytes that are not UTF-8 give nothing }
  Text := Utf8ToText(Raw);
  if Text = '' then exit;
  while Text <> '' do
  begin
    At := Pos(#10, Text);
    if At = 0 then At := Length(Text) + 1;
    Line := Copy(Text, 1, At - 1);
    Delete(Text, 1, At);
    while (Line <> '') and ((Line[1] = ' ') or (Line[1] = #9) or (Line[1] = #13)) do
      Delete(Line, 1, 1);
    while (Line <> '') and ((Line[Length(Line)] = ' ') or (Line[Length(Line)] = #9) or (Line[Length(Line)] = #13)) do
      Delete(Line, Length(Line), 1);
    if Line <> '' then
    begin
      if IsFullPath(Line) then Result := Line;
      exit;
    end;
  end;
end;

function IsInside(const Child, Parent: String): Boolean;
begin
  Result := Pos(Lowercase(AddBackslash(ExpandFileName(Parent))), Lowercase(AddBackslash(ExpandFileName(Child)))) = 1;
end;

function DefaultHome(): String;
begin
  Result := ExpandConstant('{param:HOME|}');
  if Result = '' then Result := StoredHome(WizardDirValue);
  if Result = '' then Result := ExpandConstant('{userdocs}\{#AppName}');
end;

procedure InitializeWizard;
begin
  HomePage := CreateInputDirPage(wpSelectDir,
    'Where should your meetings be kept?',
    'Transcripts, recordings, voiceprints and settings go into this folder.',
    'This folder is yours. Updating or removing {#AppName} never changes or deletes it.' + #13#10 + #13#10 +
    'If you already have a nottee folder with a "data" folder and "nottee.config.json" in it, choose that folder to keep using your meetings.',
    False, '');
  HomePage.Add('');
  if IsAdminInstallMode then
    HomePage.SubCaptionLabel.Caption := HomePage.SubCaptionLabel.Caption + #13#10 + #13#10 +
      'You are installing for all users of this PC. They share this one folder: every Windows user who starts {#AppName} reads and writes the same meetings, and needs the right to write here.';
  InitDeps(HomePage.ID);
end;

function UpdateReadyMemo(Space, NewLine, MemoUserInfoInfo, MemoDirInfo, MemoTypeInfo, MemoComponentsInfo, MemoGroupInfo, MemoTasksInfo: String): String;
var
  Programs: String;
begin
  Result := MemoDirInfo;
  if Result <> '' then Result := Result + NewLine + NewLine;
  Programs := Trim(HomePage.Values[0]);
  if Programs = '' then Programs := DefaultHome();
  Result := Result + 'Your meetings are kept in:' + NewLine + Space + Programs;
  Programs := DepsSummary(NewLine, Space);
  if Programs <> '' then Result := Result + NewLine + NewLine + Programs;
  if MemoTasksInfo <> '' then Result := Result + NewLine + NewLine + MemoTasksInfo;
end;

procedure CurPageChanged(CurPageID: Integer);
begin
  if (CurPageID = HomePage.ID) and (HomePage.Values[0] = '') then
    HomePage.Values[0] := DefaultHome();
end;

{ An update of an existing install keeps the folder it already uses }
function ShouldSkipPage(PageID: Integer): Boolean;
begin
  Result := (PageID = HomePage.ID) and (ExpandConstant('{param:HOME|}') = '') and (StoredHome(WizardDirValue) <> '');
end;

function HomeProblem(const Home, App: String): String;
begin
  Result := '';
  if (Home = '') or (ExtractFileDrive(Home) = '') then
    Result := 'Choose a full folder path for your meetings.'
  else if IsInside(Home, App) then
    Result := 'Choose a folder outside the program folder. Removing {#AppName} deletes the program folder.';
end;

function HasFiles(const Dir: String): Boolean;
var
  Found: TFindRec;
begin
  Result := False;
  if FindFirst(AddBackslash(Dir) + '*', Found) then
  begin
    try
      repeat
        if (Found.Name <> '.') and (Found.Name <> '..') then Result := True;
      until Result or not FindNext(Found);
    finally
      FindClose(Found);
    end;
  end;
end;

{ True when this installer, with the rights it runs with, can make files in
  Dir (or, if Dir does not exist yet, in the nearest folder above it). }
function CanWriteIn(const Dir: String): Boolean;
var
  Folder, Probe: String;
begin
  Folder := RemoveBackslashUnlessRoot(ExpandFileName(Dir));
  while (Folder <> '') and not DirExists(Folder) and (ExtractFileDir(Folder) <> Folder) do
    Folder := ExtractFileDir(Folder);
  Probe := AddBackslash(Folder) + 'nottee-setup-probe.tmp';
  Result := SaveStringToFile(Probe, '', False);
  if Result then DeleteFile(Probe);
end;

{ An earlier copy that was installed with administrator rights lies in a
  folder this installer cannot write to when it runs without them. Say so
  before anything is replaced, instead of failing on the first file. }
function RightsProblem(const Dir: String): String;
begin
  Result := '';
  if not CanWriteIn(Dir) then
    Result := '{#AppName} cannot write to this folder without administrator rights:' + #13#10 + Dir + #13#10 + #13#10 +
      'Nothing was changed. Close this installer, then right-click its file and choose "Run as administrator". ' +
      '(For a new install you can also choose another folder, or "Install for all users" in the first box.)';
end;

{ Why Dir cannot be the program folder, or '' when it can.
  The installer replaces the subfolders app, server, mcp, extension and
  engine\nottee_engine of the program folder (see [InstallDelete]). So it only goes into a folder that is
  new, empty, or holds an earlier nottee install; never into a folder with
  something else in it, nottee's source, or the owner's meetings. }
function ProgramFolderProblem(const Dir: String): String;
var
  D: String;
begin
  Result := '';
  D := AddBackslash(Dir);
  if DirExists(D + '.git') or FileExists(D + '.git') or DirExists(D + 'data') or FileExists(D + 'nottee.config.json') then
    Result := 'This folder already holds nottee''s source or your meetings. Choose another folder for the program; you can point to this one as the folder for your meetings.'
  else if DirExists(Dir) and HasFiles(Dir) and not FileExists(MarkerFile(Dir)) and not FileExists(D + 'app\nottee.exe') then
    Result := 'This folder is not empty and does not hold an earlier {#AppName} install. {#AppName} replaces the subfolders "app", "server", "mcp" and "extension" of its program folder. Choose a new or empty folder.';
end;

function NextButtonClick(CurPageID: Integer): Boolean;
var
  Problem: String;
begin
  Result := True;
  if CurPageID = wpSelectDir then
  begin
    Problem := ProgramFolderProblem(WizardDirValue);
    if Problem = '' then Problem := RightsProblem(WizardDirValue);
    if Problem <> '' then
    begin
      { a silent install must not wait for a click: it logs the text and stops }
      SuppressibleMsgBox(Problem, mbError, MB_OK, IDOK);
      Result := False;
    end;
  end
  else if CurPageID = HomePage.ID then
  begin
    Problem := HomeProblem(Trim(HomePage.Values[0]), WizardDirValue);
    if Problem <> '' then
    begin
      { a silent install must not wait for a click: it logs the text and stops }
      SuppressibleMsgBox(Problem, mbError, MB_OK, IDOK);
      Result := False;
    end;
  end;
end;

function TheHome(): String;
begin
  Result := Trim(HomePage.Values[0]);
  if Result = '' then Result := DefaultHome();
end;

{ Silent installs show no pages, so the same checks run here. }
function PrepareToInstall(var NeedsRestart: Boolean): String;
var
  App: String;
begin
  App := ExpandConstant('{app}');
  Result := HomeProblem(TheHome(), App);
  if Result = '' then Result := ProgramFolderProblem(App);
  if Result = '' then Result := RightsProblem(App);
  { only now, when nothing else stands in the way, is anything downloaded }
  if Result = '' then Result := InstallDeps(NeedsRestart);
end;

procedure CurStepChanged(CurStep: TSetupStep);
var
  Lines: TArrayOfString;
begin
  if CurStep = ssPostInstall then
  begin
#ifdef TestBuild
    { the test copy's own name for its start-at-login entry: see app\Autostart.cs.
      Written at every install, because [InstallDelete] empties this folder. }
    if not SaveStringToFile(ExpandConstant('{app}\app\nottee.runname'), '{#AppName}', False) then
      SuppressibleMsgBox('Could not write nottee.runname. Do not tick "Start at login" in this test copy.', mbError, MB_OK, IDOK);
#endif
    { see [Dirs]: with administrator rights the engine's environment is per user }
    if IsAdmin then
    begin
      if not SaveStringToFile(ExpandConstant('{app}\engine\per-user'), '{#AppName}\engine' + #13#10, False) then
        SuppressibleMsgBox('Could not write engine\per-user. The recording engine could not be set up in this copy. Run the installer again.', mbError, MB_OK, IDOK);
    end
    else
      DeleteFile(ExpandConstant('{app}\engine\per-user'));
    { an update keeps the folder the install already uses: leave the file alone }
    if ShouldSkipPage(HomePage.ID) then exit;
    ForceDirectories(TheHome());
    SetArrayLength(Lines, 1);
    Lines[0] := ExpandFileName(TheHome());
    if not SaveStringsToUTF8File(MarkerFile(ExpandConstant('{app}')), Lines, False) then
      SuppressibleMsgBox('Could not write ' + MarkerFile(ExpandConstant('{app}')) + '. {#AppName} would keep its meetings inside the program folder. Run the installer again.', mbError, MB_OK, IDOK);
  end;
end;

{ "Start at login" is a value under the user's Run key that the app writes
  when the owner ticks it (named "nottee"; the test build looks for
  "nottee test"). Remove it only when it starts this install.
  Removing an install for all users reaches only the Run key of the user who
  runs the removal; another user's entry stays and then starts nothing. }
procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
var
  Command: String;
begin
  if CurUninstallStep = usUninstall then
  begin
    if RegQueryStringValue(HKCU, 'Software\Microsoft\Windows\CurrentVersion\Run', '{#AppName}', Command) then
      if Pos(Lowercase(AddBackslash(ExpandConstant('{app}'))), Lowercase(Command)) > 0 then
        RegDeleteValue(HKCU, 'Software\Microsoft\Windows\CurrentVersion\Run', '{#AppName}');
  end;
end;
