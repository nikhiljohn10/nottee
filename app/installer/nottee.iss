; The nottee installer (Inno Setup 6). Built by app\build-installer.cmd, which
; passes the Node program to bundle and the version:
;   ISCC /DNodeExe=<path to node.exe> /DAppVersion=<x.y.z> nottee.iss
;
; What it installs: the Windows app, the hub, the MCP server, the two browser
; extensions, the engine's source and its setup script, and a private Node.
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

#ifndef NodeExe
  #error Pass /DNodeExe=<path to node.exe>
#endif
#ifndef AppVersion
  #define AppVersion "0.0.0"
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
AppMutex=nottee-app-running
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
; An install for all users lies in Program Files, where a program without
; administrator rights cannot write. The engine's setup, which nottee starts
; without those rights, builds the Python environment in engine\.venv, so
; this one folder is opened to the PC's users. Everything else stays
; read-only for them. The same holds for a per-user install that was run
; with administrator rights into such a folder (IsAdmin covers both); an
; ordinary per-user install needs no such step.
Name: "{app}\engine"; Permissions: users-modify; Check: IsAdmin

[InstallDelete]
; Program files of an older version, so a file that no longer exists does not
; stay behind. The engine's Python environment (engine\.venv) is kept.
Type: filesandordirs; Name: "{app}\app"
Type: filesandordirs; Name: "{app}\server"
Type: filesandordirs; Name: "{app}\mcp"
Type: filesandordirs; Name: "{app}\extension"
Type: filesandordirs; Name: "{app}\engine\nottee_engine"

[Files]
Source: "..\dist\*"; DestDir: "{app}\app"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "{#NodeExe}"; DestDir: "{app}\runtime"; DestName: "node.exe"; Flags: ignoreversion
Source: "node-license.txt"; DestDir: "{app}\runtime"; Flags: ignoreversion
Source: "{#Repo}\server\*"; DestDir: "{app}\server"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "{#Repo}\mcp\*"; DestDir: "{app}\mcp"; Flags: ignoreversion recursesubdirs createallsubdirs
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
Source: "{#Repo}\README.md"; DestDir: "{app}"; Flags: ignoreversion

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
Type: files; Name: "{app}\engine\setup.unfinished"
Type: filesandordirs; Name: "{app}\engine\.wheels"
Type: filesandordirs; Name: "{app}\engine\__pycache__"
Type: filesandordirs; Name: "{app}\engine\nottee_engine\__pycache__"

[Code]
var
  HomePage: TInputDirWizardPage;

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
  The installer replaces the subfolders app, server, mcp and extension of the
  program folder (see [InstallDelete]). So it only goes into a folder that is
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
