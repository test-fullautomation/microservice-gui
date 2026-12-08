// Install a plugin from a folder: Administrator -> Plugins -> Install from
// folder... checks the folder, shows what is wrong or what will be
// installed, copies it on Install and loads it without a restart; the same
// id again offers Replace. The main-process side (electron/plugin-install.js)
// runs here for real; only the folder dialog answers with a prepared folder.
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { app, ipcMain } = require('electron');
const { probe, sleep } = require('./harness');
const installer = require('../../electron/plugin-install.js');

const GUI = path.join(__dirname, '..', '..');
const TEMPLATE = path.join(GUI, 'examples', 'plugins', 'service-caller');
const SRC = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-plugin-src-'));
const TAB = '#appRail .sidebar-switch-tab[data-mode="plugin:service-caller/caller"]';

// Folders the "dialog" hands out, one per click.
const picks = [];
const opts = (extra) => Object.assign({ pluginsDir: path.join(app.getPath('userData'), 'plugins'),
                                        bundledDir: path.join(GUI, 'web', 'plugins') }, extra || {});
// Registered before the harness's stubs (app ready), as main.js does.
ipcMain.handle('plugin-install-pick', async () => picks.shift() || null);
ipcMain.handle('plugin-install-check', async (_e, req) => installer.checkPluginFolder(req.folder, opts()));
ipcMain.handle('plugin-install', async (_e, req) => installer.installPluginFolder(req.folder, opts({ replace: !!req.replace })));
ipcMain.handle('plugin-uninstall', async (_e, req) => installer.removeInstalledPlugin(req.id, opts()));

function copyTemplate(name, edit) {
  const dir = path.join(SRC, name);
  fs.cpSync(TEMPLATE, dir, { recursive: true });
  const file = path.join(dir, 'plugin.json');
  const m = JSON.parse(fs.readFileSync(file, 'utf-8'));
  if (edit) edit(m, dir);
  fs.writeFileSync(file, JSON.stringify(m, null, 2));
  return dir;
}

probe('GUI probe: install a plugin from a folder', async (t) => {
  const broken = copyTemplate('broken', (m, d) => { m.requires.shell = '^9.0'; fs.unlinkSync(path.join(d, 'view.js')); });
  const v1 = copyTemplate('v1');
  const v2 = copyTemplate('v2', (m, d) => {
    m.version = '0.2.0';
    fs.writeFileSync(path.join(d, 'nav.js'), fs.readFileSync(path.join(d, 'nav.js'), 'utf-8').replace(/Timeout/g, 'Time limit'));
  });

  const g = await t.open({});
  await g.js('MicroserviceManager.endo.plugins.ready.then(function () { return true; })');
  const info = () => g.js("(MicroserviceManager.endo.plugins.list().filter(function (p) { return p.id === 'service-caller'; })[0]) || null");
  t.check('the template is not installed yet', (await info()) === null, await info());
  // The demo plugin "sessions" ships off (web/plugins/index.json "off").
  const sessions = () => g.js("(MicroserviceManager.endo.plugins.list().filter(function (p) { return p.id === 'sessions'; })[0] || {}).state");
  t.check('the demo plugin Sessions is off by default', (await sessions()) === 'disabled', await sessions());
  t.check('its view is not in the nav rail', !(await g.js("!!document.querySelector('#appRail [data-mode=\"plugin:sessions/sessions\"]')")));
  const frames = async () => {
    const out = [];
    for (const f of g.win.webContents.mainFrame.framesInSubtree) {
      if (f === g.win.webContents.mainFrame) continue;
      try { out.push(await f.executeJavaScript('document.body ? document.body.innerText : ""')); } catch (e) { /* gone */ }
    }
    return out.join('\n---\n');
  };

  // ---- open Administrator -> Plugins
  await g.click('#btnAdminTools');
  for (let i = 0; i < 5 && !(await g.visible('#pluginInstallBtn')); i++) {
    await g.waitForSelector('#btnAdminPlugins', 3000);
    await g.click('#btnAdminPlugins');
    await g.waitForSelector('#pluginInstallBtn', 1500);
  }
  t.check('the Plugins dialog has "Install from folder..."', await g.visible('#pluginInstallBtn'));
  await g.waitFor(() => g.js("(function(){ var m = bootstrap.Modal.getInstance(document.getElementById('pluginsModal')); return !!m && !m._isTransitioning; })()"), 5000);
  await g.click('#pluginToggle-sessions');
  t.check('turned on, Sessions is active', await g.waitFor(async () => (await sessions()) === 'active', 8000), await sessions());
  t.check('the choice is kept on this PC', /"sessions"/.test(await g.js("localStorage.getItem('mm_plugins_enabled') || ''")));

  // ---- a broken folder: refused with the reasons, nothing copied
  picks.push(broken);
  await g.click('#pluginInstallBtn');
  t.check('a broken folder is shown as refused', await g.waitFor(() => g.js("!!document.querySelector('.plugin-install[data-ok=\"0\"]')"), 5000));
  const why = await g.js("document.getElementById('pluginInstallBox').textContent");
  t.check('the reasons are listed (shell version, missing entry)', /needs shell \^9\.0/.test(why) && /view\.js" is not in the folder/.test(why), why);
  t.check('a refused folder has no Install button', !(await g.js("!!document.getElementById('pluginInstallGo')")));
  t.check('nothing was copied', !fs.existsSync(path.join(app.getPath('userData'), 'plugins', 'service-caller')));
  await sleep(400);
  console.log('shot', await g.screenshot('plugin-install-refused'));
  await g.click('#pluginInstallCancel');

  // ---- a good folder: checked, then installed with one click and active at once
  picks.push(v1);
  await g.click('#pluginInstallBtn');
  t.check('a good folder is shown with Install', await g.waitFor(() => g.js("(document.getElementById('pluginInstallGo') || {}).textContent === 'Install'"), 5000));
  t.check('the check names the plugin and version', /Service caller.*service-caller.*0\.1\.0/.test(await g.js("document.getElementById('pluginInstallBox').textContent")));
  t.check('a check copies nothing', !fs.existsSync(path.join(app.getPath('userData'), 'plugins', 'service-caller')));
  await sleep(400);
  console.log('shot', await g.screenshot('plugin-install-check'));
  await g.click('#pluginInstallGo');
  t.check('installed: active without a restart', await g.waitFor(async () => ((await info()) || {}).state === 'active', 8000), await info());
  t.check('the files are in <userData>/plugins/service-caller', fs.existsSync(path.join(app.getPath('userData'), 'plugins', 'service-caller', 'view.js')));
  t.check('the dialog lists it as installed', await g.waitFor(() => g.js("/installed/.test((document.querySelector('[data-plugin=\"service-caller\"]') || {}).textContent || '')"), 3000));
  t.check('the check box is cleared', (await g.js("document.getElementById('pluginInstallBox').innerHTML")) === '');
  t.check('its view is in the nav rail', await g.waitFor(() => g.js(`!!document.querySelector(${JSON.stringify(TAB)})`), 5000));

  // Run v1's view, so its modules are fetched (and cached) before the replace.
  const closeDialog = async () => {
    await g.waitFor(() => g.js("(function(){ var m = bootstrap.Modal.getInstance(document.getElementById('pluginsModal')); return !!m && !m._isTransitioning; })()"), 5000);
    await g.click('#pluginsModal .btn-close');
    await sleep(500);
  };
  await closeDialog();
  await g.click(TAB);
  t.check('v1 runs (left pane: "Timeout 10 s")', await g.waitFor(async () => /Timeout 10 s/.test(await frames()), 8000), await frames());
  await g.click('#btnAdminTools');
  for (let i = 0; i < 5 && !(await g.visible('#pluginInstallBtn')); i++) {
    await g.waitForSelector('#btnAdminPlugins', 3000);
    await g.click('#btnAdminPlugins');
    await g.waitForSelector('#pluginInstallBtn', 1500);
  }
  await g.waitFor(() => g.js("(function(){ var m = bootstrap.Modal.getInstance(document.getElementById('pluginsModal')); return !!m && !m._isTransitioning; })()"), 5000);

  // ---- the same id again: Replace, and the new code is what runs
  picks.push(v2);
  await g.click('#pluginInstallBtn');
  t.check('the same id again offers Replace', await g.waitFor(() => g.js("(document.getElementById('pluginInstallGo') || {}).textContent === 'Replace'"), 5000));
  t.check('it names the installed version', /Replaces the installed version 0\.1\.0/.test(await g.js("document.getElementById('pluginInstallBox').textContent")));
  await g.click('#pluginInstallGo');
  t.check('replaced: version 0.2.0 is active', await g.waitFor(async () => { const i = await info(); return i && i.state === 'active' && i.version === '0.2.0'; }, 8000), await info());

  await closeDialog();
  await g.click(TAB);
  t.check('the view runs the new code, not a cached copy (left pane: "Time limit")',
          await g.waitFor(async () => /Time limit/.test(await frames()), 8000), await frames());

  // ---- after a reload it is still there
  await g.js('location.reload(), true');
  await sleep(1500);
  await g.js('MicroserviceManager.endo.plugins.ready.then(function () { return true; })');
  const after = await info();
  t.check('after a reload the installed 0.2.0 loads from the plugins folder', after && after.source === 'installed' && after.version === '0.2.0' && after.state === 'active', after);
  t.check('after a reload Sessions is still on', (await sessions()) === 'active', await sessions());

  // ---- Remove: asks first, then unloads it and deletes its folder
  const openDialog = async (sel) => {
    await g.click('#btnAdminTools');
    for (let i = 0; i < 5 && !(await g.visible(sel)); i++) {
      await g.waitForSelector('#btnAdminPlugins', 3000);
      await g.click('#btnAdminPlugins');
      await g.waitForSelector(sel, 1500);
    }
    await g.waitFor(() => g.js("(function(){ var m = bootstrap.Modal.getInstance(document.getElementById('pluginsModal')); return !!m && !m._isTransitioning; })()"), 5000);
  };
  const installedDir = path.join(app.getPath('userData'), 'plugins', 'service-caller');
  await openDialog('#pluginRemove-service-caller');
  t.check('an installed plugin has Remove', await g.visible('#pluginRemove-service-caller'));
  t.check('a bundled plugin has no Remove', !(await g.js("!!document.getElementById('pluginRemove-charts')")));
  await g.click('#pluginRemove-service-caller');
  t.check('Remove asks first', await g.waitFor(() => g.visible('#pluginRemoveYes-service-caller'), 3000));
  await g.click('#pluginRemoveNo-service-caller');
  t.check('Cancel keeps it', await g.waitFor(() => g.visible('#pluginRemove-service-caller'), 3000) && fs.existsSync(installedDir));
  await g.click('#pluginRemove-service-caller');
  await g.waitFor(() => g.visible('#pluginRemoveYes-service-caller'), 3000);
  await sleep(300);
  console.log('shot', await g.screenshot('plugin-remove-confirm').catch((e) => 'skipped: ' + e.message));
  await g.click('#pluginRemoveYes-service-caller');
  t.check('removed: gone from the list', await g.waitFor(async () => (await info()) === null, 8000), await info());
  t.check('its folder is deleted', !fs.existsSync(installedDir));
  t.check('its view left the nav rail', !(await g.js(`!!document.querySelector(${JSON.stringify(TAB)})`)));

  // ---- an installed plugin that hides a bundled one: removing it brings the bundled one back
  const bundledTitle = await g.js("(MicroserviceManager.endo.plugins.list().filter(function (p) { return p.id === 'charts'; })[0] || {}).title");
  picks.push(copyTemplate('charts', (m) => { m.plugin = 'charts'; m.title = 'My charts'; }));
  await g.click('#pluginInstallBtn');
  await g.waitFor(() => g.js("(document.getElementById('pluginInstallGo') || {}).textContent === 'Install'"), 5000);
  t.check('installing over a bundled id warns', /ships with the GUI/.test(await g.js("document.getElementById('pluginInstallBox').textContent")));
  await g.click('#pluginInstallGo');
  const charts = () => g.js("MicroserviceManager.endo.plugins.list().filter(function (p) { return p.id === 'charts'; })[0] || null");
  t.check("the installed one takes the bundled one's place", await g.waitFor(async () => { const c = await charts(); return c && c.source === 'installed' && c.state === 'active'; }, 8000), await charts());
  await g.waitFor(() => g.visible('#pluginRemove-charts'), 3000);
  await g.click('#pluginRemove-charts');
  t.check('the question says the bundled one comes back', await g.waitFor(async () => /ships with the GUI comes back/.test(await g.js("(document.querySelector('[data-plugin=\"charts\"]') || {}).textContent || ''")), 3000));
  await g.click('#pluginRemoveYes-charts');
  t.check('removed: the bundled charts plugin is back and active', await g.waitFor(async () => {
    const c = await charts(); return c && c.source === 'bundled' && c.state === 'active' && c.title === bundledTitle;
  }, 8000), await charts());
  t.check('its tile kind is registered again', await g.js("!!(MicroserviceManager.endo.kinds['signal-strip'])"));
  fs.rmSync(SRC, { recursive: true, force: true });
});
