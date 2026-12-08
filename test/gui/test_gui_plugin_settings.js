// Plugin settings (contributes.settings) and binds.service: the template
// plugin examples/plugins/service-caller, installed in the probe's own
// profile, shows its settings under Configuration -> Plugins; until a
// service is chosen its calls are refused with the way out; choosing one
// loads the plugin again, bound to that service, on the view the user is on.
// No bridge runs, so a bound call ends in a BridgeError instead.
'use strict';

const fs = require('fs');
const path = require('path');
const { app } = require('electron');
const { probe, sleep } = require('./harness');

const ID = 'service-caller';
const TAB = '#appRail .sidebar-switch-tab[data-mode="plugin:service-caller/caller"]';
const TARGET = '#pluginSetting-service-caller-target';
const TIMEOUT = '#pluginSetting-service-caller-timeoutSeconds';

probe('GUI probe: plugin settings', async (t) => {
  // Installed plugins live in <userData>/plugins/<id>/ (the probe's temporary profile).
  const dest = path.join(app.getPath('userData'), 'plugins', ID);
  fs.cpSync(path.join(__dirname, '..', '..', 'examples', 'plugins', ID), dest, { recursive: true });

  const g = await t.open({});
  await g.js('MicroserviceManager.endo.plugins.ready.then(function () { return true; })');
  const info = () => g.js(`(MicroserviceManager.endo.plugins.list().filter(function (p) { return p.id === ${JSON.stringify(ID)}; })[0]) || null`);
  t.check('the installed template plugin is active', ((await info()) || {}).state === 'active', await info());

  // Text of the plugin's frames (sandboxed; read from the main process).
  const frames = async () => {
    const out = [];
    for (const f of g.win.webContents.mainFrame.framesInSubtree) {
      if (f === g.win.webContents.mainFrame) continue;
      try { out.push(await f.executeJavaScript('document.body ? document.body.innerText : ""')); } catch (e) { /* gone */ }
    }
    return out.join('\n---\n');
  };
  const clickCall = async () => {
    for (const f of g.win.webContents.mainFrame.framesInSubtree) {
      if (f === g.win.webContents.mainFrame) continue;
      try { await f.executeJavaScript("(function(){ var b = document.querySelector('.sc button'); if (b) b.click(); return !!b; })()"); } catch (e) { /* gone */ }
    }
  };

  // ---- the view, before a service is chosen
  t.check('its view is in the nav rail', await g.waitFor(() => g.visible(TAB), 8000));
  await g.click(TAB);
  t.check('the page says no service is chosen', await g.waitFor(async () => /no service \(choose one first\)/.test(await frames()), 8000), await frames());
  await clickCall();
  t.check('a call without a service is refused with the way out (NotBound, Configuration)',
          await g.waitFor(async () => /NotBound: no service chosen: pick one under Configuration/.test(await frames()), 5000), await frames());

  // ---- Configuration -> Plugins
  await g.click('#btnSettings');
  const panes = () => g.js("Array.prototype.map.call(document.querySelectorAll('#settingsForm .settings-nav .nav-link'), function (b) { return b.getAttribute('data-pane'); }).join()");
  t.check('Configuration lists its sections on the left (General first, Plugins last)',
          await g.waitFor(async () => (await panes()) === 'general,network,bridge,startup,plugins', 5000), await panes());
  // Bootstrap moves the focus into the dialog once it has slid in.
  await g.waitFor(() => g.js("(function(){ var m = bootstrap.Modal.getInstance(document.getElementById('settingsModal')); return !!m && !m._isTransitioning; })()"), 5000);
  t.check('it opens on General, one pane at a time',
          (await g.visible('#settingPythonPath')) && !(await g.visible('#settingBridgePort')) && !(await g.visible(TARGET)));
  await g.js("document.getElementById('settingsTab-general').focus(), true");
  await g.key('Down');
  t.check('Down moves to the next section (keyboard)', await g.waitFor(() => g.visible('#settingConsulPath'), 3000) &&
          (await g.js('document.activeElement && document.activeElement.id')) === 'settingsTab-network');
  await g.click('#settingsTab-plugins');
  t.check('Configuration has a Plugins section with the plugin\'s settings', await g.waitFor(() => g.visible(TARGET), 5000));
  t.check('plugins without settings are listed too (e.g. Charts)',
          /No settings[\s\S]*Charts/.test(await g.js("(document.querySelector('.plugin-settings-none') || {}).textContent || ''")));
  t.check('the service field offers the Consul services the GUI sees (datalist)',
          await g.js(`document.querySelector(${JSON.stringify(TARGET)}).getAttribute('list') === 'pluginSettingServices' && !!document.getElementById('pluginSettingServices')`));
  t.check('the defaults are shown', (await g.js(`document.querySelector(${JSON.stringify(TIMEOUT)}).value`)) === '10' &&
          (await g.js(`document.getElementById('pluginSetting-service-caller-pretty').checked`)) === true);
  await g.js(`document.getElementById('settingPluginsTitle').scrollIntoView(), true`);
  await sleep(1200);
  console.log('shot', await g.screenshot('plugin-settings'));

  const setValue = (sel, v) => g.js(`(function(){ var i = document.querySelector(${JSON.stringify(sel)});
    i.value = ${JSON.stringify(v)}; i.dispatchEvent(new Event('change')); return true; })()`);

  // A bad name is refused and nothing is stored.
  await setValue(TARGET, '10.0.0.5:50051');
  t.check('an address is refused (marked invalid, not stored)', await g.waitFor(() => g.js(`document.querySelector(${JSON.stringify(TARGET)}).classList.contains('is-invalid')`), 3000) &&
          (await g.js(`MicroserviceManager.endo.plugins.settings('service-caller').target`)) === '');

  // A Consul name binds the plugin; it is loaded again on the same view.
  await setValue(TARGET, 'greeter-demo');
  t.check('the choice is stored per user on this PC', await g.waitFor(async () =>
    /"service-caller":\{"target":"greeter-demo"/.test(await g.js("localStorage.getItem('mm_plugin_settings') || ''")), 5000),
    await g.js("localStorage.getItem('mm_plugin_settings')"));
  t.check('the field is no longer marked invalid', !(await g.js(`document.querySelector(${JSON.stringify(TARGET)}).classList.contains('is-invalid')`)));
  t.check('the user stays on the plugin\'s view', await g.waitFor(() => g.visible(TAB + '.active'), 5000));
  t.check('the reloaded page calls the chosen service', await g.waitFor(async () => /Calls greeter-demo/.test(await frames()), 8000), await frames());
  await setValue(TIMEOUT, '3');
  t.check('a number setting reaches the plugin (left pane: Timeout 3 s)', await g.waitFor(async () => /Timeout 3 s/.test(await frames()), 8000), await frames());

  await g.key('Escape');
  await sleep(500);
  await clickCall();
  t.check('a bound call is no longer NotBound (no bridge here: BridgeError)',
          await g.waitFor(async () => { const s = await frames(); return /BridgeError|Error/.test(s) && !/NotBound/.test(s); }, 8000), await frames());
  await sleep(800);
  console.log('shot', await g.screenshot('plugin-settings-view'));

  // ---- the setting survives a reload of the page
  await g.js('location.reload(), true');
  await sleep(1500);
  await g.js('MicroserviceManager.endo.plugins.ready.then(function () { return true; })');
  t.check('after a reload the plugin is still bound to greeter-demo',
          (await g.js(`MicroserviceManager.endo.plugins.settings('service-caller').target`)) === 'greeter-demo');
});
