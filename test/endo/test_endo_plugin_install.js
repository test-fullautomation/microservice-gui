// Install a plugin from a folder (electron/plugin-install.js): what is
// refused, what is copied, and replacing an installed plugin.
//   node test/endo/test_endo_plugin_install.js      (from the GUI folder)
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const I = require('../../electron/plugin-install.js');

const GUI = path.join(__dirname, '..', '..');
const TEMPLATE = path.join(GUI, 'examples', 'plugins', 'service-caller');
const BUNDLED = path.join(GUI, 'web', 'plugins');

let failures = 0;
let passes = 0;
function check(name, cond, extra) {
  if (cond) { passes++; console.log('PASS', name); }
  else { failures++; console.log('FAIL', name, extra !== undefined ? JSON.stringify(extra).slice(0, 600) : ''); }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'endo-install-'));
const pluginsDir = path.join(tmp, 'userData', 'plugins');
const opts = (extra) => Object.assign({ pluginsDir, bundledDir: BUNDLED }, extra || {});

/** A copy of the template under tmp/src/<name>, changed by `edit(manifest, dir)`. */
let n = 0;
function source(edit) {
  const dir = path.join(tmp, 'src', 'p' + (n++));
  fs.cpSync(TEMPLATE, dir, { recursive: true });
  if (edit) {
    const file = path.join(dir, 'plugin.json');
    const m = JSON.parse(fs.readFileSync(file, 'utf-8'));
    const out = edit(m, dir);
    fs.writeFileSync(file, typeof out === 'string' ? out : JSON.stringify(out || m, null, 2));
  }
  return dir;
}
const has = (list, re) => (list || []).some((s) => re.test(s));

try {
  // ---- the template passes and nothing is written by a check
  const good = source();
  const c = I.checkPluginFolder(good, opts());
  check('the template passes the check', c.ok && c.id === 'service-caller' && !c.errors.length, c);
  check('a check reports file count and no installed copy', c.files >= 3 && c.existing === null, c);
  check('a check writes nothing', !fs.existsSync(pluginsDir));

  // ---- refusals
  const r = (name, dir, re, o) => {
    const res = I.checkPluginFolder(dir, opts(o));
    check(name, !res.ok && has(res.errors, re), res.errors);
  };
  r('a missing folder is refused', path.join(tmp, 'nope'), /folder not found/);
  const file = path.join(tmp, 'a-file.txt');
  fs.writeFileSync(file, 'x');
  r('a file is refused', file, /not a folder/);
  const empty = path.join(tmp, 'src', 'empty');
  fs.mkdirSync(empty, { recursive: true });
  r('a folder without plugin.json is refused', empty, /no plugin\.json/);
  r('invalid JSON is refused', source(() => '{ "plugin": '), /not valid JSON/);
  r('a manifest that is not an object is refused', source(() => '[1]'), /JSON object/);
  r('an invalid id is refused', source((m) => { m.plugin = 'Bad_Id'; }), /plugin/);
  r('a schema error is refused (unknown field)', source((m) => { m.extra = 1; }), /^S /);
  r('a shell it cannot run on is refused', source((m) => { m.requires.shell = '^9.0'; }), /R9 .*needs shell/);
  r('an unknown capability is refused', source((m) => { m.requires.capabilities = ['disk.wipe']; }), /unknown capability/);
  r('a missing entry is refused', source((m, d) => { fs.unlinkSync(path.join(d, 'view.js')); }), /view\.js" is not in the folder/);
  r('an entry leaving the folder is refused', source((m) => { m.contributes['stage.views'][0].entry = 'a/../../x.js'; }), /leaves the plugin folder|^S /);
  r('a missing imported module is refused', source((m, d) => {
    fs.appendFileSync(path.join(d, 'view.js'), "\nimport { x } from './lib/helper.js';\n");
  }), /view\.js imports "lib\/helper\.js", which is not in the folder/);
  r('an import leaving the folder is refused', source((m, d) => {
    fs.appendFileSync(path.join(d, 'nav.js'), "\nimport '../../secret.js';\n");
  }), /leaves the plugin folder/);
  r('a window plugin whose main is missing is refused', source((m) => {
    m.isolation = 'window'; m.main = 'main.js';
  }), /main: "main\.js" is not in the folder/);
  r('a window plugin whose main is outside is refused', source((m) => {
    m.isolation = 'window'; m.main = '../other/main.js';
  }), /outside the plugin folder/);
  fs.mkdirSync(pluginsDir, { recursive: true });
  const inside = path.join(pluginsDir, 'already-here');
  fs.cpSync(TEMPLATE, inside, { recursive: true });
  r('a folder inside the plugins folder is refused', inside, /already in the plugins folder/);
  fs.rmSync(inside, { recursive: true, force: true });

  // A link inside the folder (a junction on Windows needs no admin rights).
  const linked = source();
  let linkMade = false;
  try { fs.symlinkSync(tmp, path.join(linked, 'escape'), 'junction'); linkMade = true; } catch (e) { /* not allowed here */ }
  if (linkMade) r('a folder holding a link is refused', linked, /is a link/);
  else console.log('SKIP a folder holding a link (cannot create one here)');

  // Imports of modules that do exist pass.
  const withLib = source((m, d) => {
    fs.mkdirSync(path.join(d, 'lib'));
    fs.writeFileSync(path.join(d, 'lib', 'helper.js'), 'export const x = 1;\n');
    fs.appendFileSync(path.join(d, 'view.js'), "\nimport { x } from './lib/helper.js';\n");
  });
  const wl = I.checkPluginFolder(withLib, opts());
  check('imported modules that exist pass', wl.ok, wl.errors);

  // ---- install
  const inst = I.installPluginFolder(good, opts());
  const dest = path.join(pluginsDir, 'service-caller');
  check('install copies the folder to <plugins>/<id>', inst.ok && inst.installed && !inst.replaced &&
        fs.existsSync(path.join(dest, 'plugin.json')) && fs.existsSync(path.join(dest, 'view.js')), inst);
  check('install returns the file:// base of the folder', /^file:\/\/.*\/service-caller\/$/.test(inst.base || ''), inst.base);
  check('no staging folder is left behind', fs.readdirSync(pluginsDir).every((x) => !x.startsWith('.')), fs.readdirSync(pluginsDir));

  // A refused folder is not copied.
  const bad = source((m) => { m.plugin = 'refused-one'; m.requires.shell = '^9.0'; });
  const rb = I.installPluginFolder(bad, opts());
  check('a refused folder is not installed', !rb.ok && !fs.existsSync(path.join(pluginsDir, 'refused-one')), rb);

  // ---- the same id again: a conflict until replace is asked for
  const v2 = source((m, d) => { m.version = '0.2.0'; fs.writeFileSync(path.join(d, 'NEW.txt'), 'v2'); });
  const again = I.checkPluginFolder(v2, opts());
  check('a check names the installed version', again.ok && again.existing && again.existing.version === '0.1.0', again);
  const conflict = I.installPluginFolder(v2, opts());
  check('installing over an installed plugin needs replace', !conflict.ok && conflict.conflict && has(conflict.errors, /already installed \(version 0\.1\.0\)/), conflict);
  check('the conflict left the installed copy alone', !fs.existsSync(path.join(dest, 'NEW.txt')));
  const rep = I.installPluginFolder(v2, opts({ replace: true }));
  const now = JSON.parse(fs.readFileSync(path.join(dest, 'plugin.json'), 'utf-8'));
  check('replace swaps in the new version', rep.ok && rep.replaced && now.version === '0.2.0' && fs.existsSync(path.join(dest, 'NEW.txt')), rep);
  check('nothing but the plugin is left in the plugins folder', fs.readdirSync(pluginsDir).join() === 'service-caller', fs.readdirSync(pluginsDir));

  // .git and friends are not copied.
  const withGit = source((m, d) => { m.plugin = 'with-git'; fs.mkdirSync(path.join(d, '.git')); fs.writeFileSync(path.join(d, '.git', 'HEAD'), 'x'); });
  const g = I.installPluginFolder(withGit, opts());
  check('.git is not copied', g.ok && !fs.existsSync(path.join(pluginsDir, 'with-git', '.git')), g);

  // ---- remove
  const rm = I.removeInstalledPlugin('service-caller', opts());
  check('remove deletes <plugins>/<id> and reports its version', rm.ok && rm.version === '0.2.0' && !fs.existsSync(dest), rm);
  check('remove leaves no hidden folder behind', fs.readdirSync(pluginsDir).every((x) => !x.startsWith('.')), fs.readdirSync(pluginsDir));
  const rm2 = I.removeInstalledPlugin('service-caller', opts());
  check('removing it again: not installed', !rm2.ok && has(rm2.errors, /not installed/), rm2);
  const rm3 = I.removeInstalledPlugin('../userData', opts());
  check('an id with a path in it is refused', !rm3.ok && has(rm3.errors, /not a plugin id/), rm3);
  check('a refused id removed nothing', fs.existsSync(pluginsDir));
  const stray = path.join(pluginsDir, '.old-x-1-1');
  fs.mkdirSync(stray);
  const rm4 = I.removeInstalledPlugin('with-git', opts());
  check('a removal also clears leftovers of earlier ones', rm4.ok && !fs.existsSync(stray), fs.readdirSync(pluginsDir));

  // ---- warnings
  const bundledId = fs.readdirSync(BUNDLED).find((x) => fs.existsSync(path.join(BUNDLED, x, 'plugin.json')));
  if (bundledId) {
    const shadow = I.checkPluginFolder(source((m) => { m.plugin = bundledId; }), opts());
    check('an id that ships with the GUI is a warning, not an error', shadow.bundled && has(shadow.warnings, /ships with the GUI/), shadow);
    const sh = source((m) => { m.plugin = bundledId; });
    const shInst = I.installPluginFolder(sh, opts());
    const shRm = I.removeInstalledPlugin(bundledId, opts());
    check('removing a plugin that hides a bundled one says so', shInst.ok && shRm.ok && shRm.bundled === true, [shInst.errors, shRm]);
  }
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log('\n' + passes + ' passed, ' + failures + ' failed');
process.exit(failures ? 1 : 0);
