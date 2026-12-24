// Turns dependencies.json into the table the installer reads
// (app/installer/deps.generated.iss). Run by app\build-installer.cmd, so the
// installer's page "Programs nottee needs" always says what the public file
// says. The output is Pascal for Inno Setup and is not kept in git.
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const deps = JSON.parse(fs.readFileSync(path.join(root, 'dependencies.json'), 'utf8'));
const out = path.join(root, 'app', 'installer', 'deps.generated.iss');

const text = (value) => `'${String(value ?? '').replace(/'/g, "''").replace(/[\r\n]+/g, ' ')}'`;
const megabytes = (bytes) => (bytes ? String(Math.max(1, Math.round(bytes / 1048576))) : '0');
const fail = (message) => { console.error(`dependencies.json: ${message}`); process.exit(1); };

const lines = ['{ Made from dependencies.json by scripts/make-installer-deps.js. Do not edit. }', '', 'procedure FillDeps;', 'begin'];
const programs = deps.programs || [];
const offers = [];
programs.forEach((program, index) => {
  if (!/^[a-z0-9]+$/.test(program.id || '')) fail(`a program has no plain id: ${JSON.stringify(program.id)}`);
  for (const offer of program.offers || []) {
    if (!/^https:\/\//.test(offer.url || '')) fail(`${program.id}: a download address must start with https://`);
    if (offer.sha256 && !/^[0-9a-f]{64}$/.test(offer.sha256)) fail(`${program.id}: a checksum must be 64 hexadecimal characters`);
    if (!offer.sha256 && !program.checksumNote) fail(`${program.id}: an offer without a checksum needs a checksumNote that says why`);
    if (!offer.sha256 && !program.signedBy) fail(`${program.id}: an offer without a checksum needs "signedBy", the company whose signature the file must carry`);
    offers.push({ ...offer, dep: index });
  }
  if ((program.offers || []).length && !(program.offers || []).some((o) => o.default)) fail(`${program.id}: one offer must be the default`);
});
lines.push(`  SetArrayLength(Deps, ${programs.length});`);
programs.forEach((program, index) => {
  const run = String(program.run || '');
  lines.push(
    `  Deps[${index}].Id := ${text(program.id)};`,
    `  Deps[${index}].Name := ${text(program.name)};`,
    `  Deps[${index}].UsedFor := ${text(program.usedFor)};`,
    `  Deps[${index}].Required := ${program.required ? 'True' : 'False'};`,
    `  Deps[${index}].Minimum := ${text(program.minimum)};`,
    `  Deps[${index}].Site := ${text(program.site)};`,
    `  Deps[${index}].Installs := ${text(program.installs)};`,
    `  Deps[${index}].RunParams := ${text(run.replace(/^msiexec \/i <file>\s*/, '').replace(/^<file>\s*/, ''))};`,
    `  Deps[${index}].IsMsi := ${/^msiexec /.test(run) ? 'True' : 'False'};`,
    `  Deps[${index}].NeedsAdmin := ${program.needsAdministrator ? 'True' : 'False'};`,
    `  Deps[${index}].Signer := ${text(/^[A-Za-z0-9 .,&-]*$/.test(program.signedBy || '') ? program.signedBy : '')};`,
  );
});
lines.push(`  SetArrayLength(Offers, ${offers.length});`);
offers.forEach((offer, index) => {
  const name = decodeURIComponent(new URL(offer.url).pathname.split('/').pop() || '');
  const file = /\.(msi|exe)$/i.test(name) ? name : `${programs[offer.dep].id}-setup.exe`;
  lines.push(
    `  Offers[${index}].Dep := ${offer.dep};`,
    `  Offers[${index}].Line := ${Number(offer.line) || 0};`,
    `  Offers[${index}].IsDefault := ${offer.default ? 'True' : 'False'};`,
    `  Offers[${index}].Version := ${text(offer.version)};`,
    `  Offers[${index}].Status := ${text(offer.status)};`,
    `  Offers[${index}].Url := ${text(offer.url)};`,
    `  Offers[${index}].Sha256 := ${text(offer.sha256)};`,
    `  Offers[${index}].FileName := ${text(file.replace(/[^A-Za-z0-9._-]/g, '_'))};`,
    `  Offers[${index}].Megabytes := ${megabytes(offer.bytes)};`,
  );
});
lines.push('end;', '');
fs.writeFileSync(out, `\uFEFF${lines.join('\r\n')}`);
console.log(`app\\installer\\deps.generated.iss  ${programs.length} programs, ${offers.length} downloads`);
