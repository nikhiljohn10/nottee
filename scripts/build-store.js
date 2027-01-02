'use strict';
// Builds the package for the Microsoft Store: app/store/out/nottee-<version>.msix.
// Build the app first (app\build.cmd). See docs/STORE.md.
//
//   node scripts/build-store.js           the package to upload (needs the parts
//                                         named in app/store/parts.json)
//   node scripts/build-store.js --trial   a package under another name, with
//                                         the Node.js and Python 3.11 of this
//                                         PC, for trying it next to a real nottee
//
// The package is not signed here: the Store signs it. A trial is registered
// from its folder, app/store/out/trial, which needs Windows' developer mode.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const buildNumber = require('./build-number');

const ROOT = path.resolve(__dirname, '..');
const at = (...parts) => path.join(ROOT, ...parts);
const trial = process.argv.includes('--trial');
const out = at('app', 'store', 'out');
const layout = path.join(out, trial ? 'trial' : 'package');
const { version } = JSON.parse(fs.readFileSync(at('package.json'), 'utf8'));

function run(file, args) {
  const done = spawnSync(file, args, { encoding: 'utf8', maxBuffer: 1 << 28 });
  if (done.error) throw done.error;
  if (done.status !== 0) throw new Error(`${path.basename(file)} failed:\n${(done.stdout + done.stderr).slice(-3000)}`);
  return done.stdout.trim();
}

// Microsoft's packaging tools come with the app's own packages.
function tool(name) {
  const base = at('app', '.packages', 'microsoft.windows.sdk.buildtools');
  for (const v of fs.existsSync(base) ? fs.readdirSync(base).sort().reverse() : []) {
    const bin = path.join(base, v, 'bin');
    for (const sdk of fs.existsSync(bin) ? fs.readdirSync(bin).sort().reverse() : []) {
      const file = path.join(bin, sdk, 'x64', name);
      if (fs.existsSync(file)) return file;
    }
  }
  throw new Error(`${name} was not found in app\\.packages. Run app\\build.cmd first.`);
}

const copy = (from, to, keep = () => true) => fs.cpSync(from, path.join(layout, to), { recursive: true, filter: (file) => path.basename(file) !== '__pycache__' && !file.endsWith('.pyc') && keep(path.relative(from, file).replaceAll('\\', '/')) });

// Python without its tests, its documentation and whatever was installed
// into it: the engine gets an environment of its own.
const partOfPython = (rel) => !/^(Doc|Tools|Scripts|include|libs|share|tcl|Lib\/(test|idlelib|tkinter|lib2to3\/tests|turtledemo|site-packages\/.+))(\/|$)/i.test(rel);

function parts() {
  if (trial) {
    const python = run('py', ['-3.11', '-c', 'import sys; print(sys.base_prefix)']);
    return { node: process.execPath, python };
  }
  // The official ones, unpacked by hand into app/store/parts after a look at
  // where they come from; every file that is used is checked here.
  const list = JSON.parse(fs.readFileSync(at('app', 'store', 'parts.json'), 'utf8'));
  for (const part of list) {
    const file = at('app', 'store', 'parts', part.file);
    if (!fs.existsSync(file)) throw new Error(`${part.file} is missing in app\\store\\parts. It comes from ${part.url}`);
    const hash = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
    if (hash !== part.sha256) throw new Error(`${part.file} is not the file named in parts.json (SHA-256 ${hash}).`);
    const to = at('app', 'store', 'parts', part.name);
    fs.rmSync(to, { recursive: true, force: true });
    fs.mkdirSync(to, { recursive: true });
    // Windows' own tar reads zip files; another one in PATH may not.
    run(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe'), ['-xf', file, '-C', to]);
  }
  return { node: at('app', 'store', 'parts', 'node', list.find((p) => p.name === 'node').inside), python: at('app', 'store', 'parts', 'python', list.find((p) => p.name === 'python').inside) };
}

const identity = JSON.parse(fs.readFileSync(at('app', 'store', 'identity.json'), 'utf8'));
if (!trial && /placeholder/.test(identity.name + identity.publisher)) throw new Error('app\\store\\identity.json still holds placeholders. Partner Center shows the real values under Product identity.');
if (!fs.existsSync(at('app', 'dist', 'nottee.exe'))) throw new Error('app\\dist\\nottee.exe is missing. Run app\\build.cmd first.');

const { node, python } = parts();
fs.rmSync(layout, { recursive: true, force: true });
fs.mkdirSync(layout, { recursive: true });
// At the top of the package, not in a folder "app": there Windows looks for
// the parts of the window (ms-appx:///). The indexes are joined below.
copy(at('app', 'dist'), '.', (rel) => !/\.(pdb|pri)$/.test(rel));
copy(at('server'), 'server');
copy(at('mcp'), 'mcp');
copy(at('engine', 'nottee_engine'), 'engine/nottee_engine');
for (const file of ['setup.cmd', 'preflight.py', 'fetch_wheels.py', 'requirements.txt', 'requirements-gpu.txt', 'requirements-tools.txt']) copy(at('engine', file), `engine/${file}`);
for (const file of ['package.json', 'dependencies.json', 'README.md', 'LICENSE']) copy(at(file), file);
fs.mkdirSync(path.join(layout, 'node'));
fs.copyFileSync(node, path.join(layout, 'node', 'node.exe'));
copy(python, 'python', partOfPython);
// The engine's packages need Microsoft's C++ libraries, which a new PC may not
// have. Python looks for them next to python.exe, and not among the libraries
// the Store installs with the package. Taken from this PC (the Visual C++
// Redistributable puts them there), and only when Microsoft signed them.
for (const name of ['msvcp140.dll', 'msvcp140_1.dll', 'msvcp140_2.dll', 'concrt140.dll']) {
  const file = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', name);
  const signer = run('powershell.exe', ['-NoProfile', '-Command', `$s = Get-AuthenticodeSignature -LiteralPath '${file}'; if ($s.Status -eq 'Valid') { $s.SignerCertificate.Subject }`]);
  if (!/O=Microsoft Corporation/.test(signer)) throw new Error(`${name} in System32 is missing or not signed by Microsoft. Install the Visual C++ Redistributable (x64).`);
  fs.copyFileSync(file, path.join(layout, 'python', name));
}
if (!trial) {
  // Both licences ask to be passed on with the program.
  fs.mkdirSync(path.join(layout, 'licences'));
  for (const part of JSON.parse(fs.readFileSync(at('app', 'store', 'parts.json'), 'utf8'))) {
    const licence = at('app', 'store', 'parts', part.name, part.licence);
    if (fs.existsSync(licence)) fs.copyFileSync(licence, path.join(layout, 'licences', `${part.name}.txt`));
    else throw new Error(`The licence of ${part.name} was not found at ${part.licence}.`);
  }
}
copy(at('app', 'store', 'images'), 'images');
// A number of its own: copied over the one of the installer's build.
const build = buildNumber.write(layout);
// The name of the folder for the owner's meetings, in their profile.
fs.writeFileSync(path.join(layout, 'nottee.store'), trial ? 'nottee-store-trial\n' : 'nottee\n');

const values = { ...identity, version, display: 'nottee', alias: 'nottee.exe' };
if (trial) Object.assign(values, { name: 'nottee.trial', publisher: 'CN=nottee-trial', display: 'nottee (Store trial)', alias: 'nottee-trial.exe' });
const manifest = fs.readFileSync(at('app', 'store', 'AppxManifest.template.xml'), 'utf8').replace(/\{\{(\w+)\}\}/g, (_, key) => String(values[key]).replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`));
fs.writeFileSync(path.join(layout, 'AppxManifest.xml'), manifest);

// The index Windows uses to pick a logo for the size and the scale it needs.
const makepri = tool('makepri.exe');
const priconfig = path.join(out, 'priconfig.xml');
run(makepri, ['createconfig', '/cf', priconfig, '/dq', 'en-US', '/o']);
// One index with every size in it, not one file for each scale.
fs.writeFileSync(priconfig, fs.readFileSync(priconfig, 'utf8').replace(/<packaging>[\s\S]*?<\/packaging>/, ''));
const images = path.join(out, 'pri');
fs.rmSync(images, { recursive: true, force: true });
fs.cpSync(at('app', 'store', 'images'), path.join(images, 'images'), { recursive: true });
fs.copyFileSync(path.join(layout, 'AppxManifest.xml'), path.join(images, 'AppxManifest.xml'));
for (const name of fs.readdirSync(at('app', 'dist')).filter((n) => n.endsWith('.pri'))) fs.copyFileSync(at('app', 'dist', name), path.join(images, name));
run(makepri, ['new', '/pr', images, '/cf', priconfig, '/mn', path.join(images, 'AppxManifest.xml'), '/of', path.join(layout, 'resources.pri'), '/o']);

const file = path.join(out, `nottee-${version}${trial ? '-trial' : ''}.msix`);
run(tool('makeappx.exe'), ['pack', '/d', layout, '/p', file, '/o', '/h', 'SHA256']);
console.log(`${path.relative(ROOT, file)}  ${Math.round(fs.statSync(file).size / 1048576)} MB, build ${build.number}`);
