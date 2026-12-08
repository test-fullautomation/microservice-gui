// Clicking a service that delivers a plugin (Meta.gui_plugin) not allowed
// yet: an administrator is asked in a popup. Install allows it and opens its
// view; Not now shows the service as usual, is remembered, and leaves an
// Install button above the panel. Other views only see that an
// administrator can turn it on. Consul is faked in the page (MM.consulClient)
// and the plugin folder is the test fixture, offered as "local", so no
// bridge, Consul or download is involved.
'use strict';

const { probe, sleep } = require('./harness');

const FIX = '../test/endo/fixtures/service-plugins/';
const CONSUL = 'http://127.0.0.1:8599';
const SERVICES = {
  'session-manager-demo': { gui: 'SessionsDemo0.1.0', gui_plugin: 'sessions-demo' },
  'configuration-hub-demo': { gui: 'ConfigDemo0.1.0', gui_plugin: 'config-demo' },
  'overreaching-demo': { gui: 'RefusedDemo0.1.0', gui_plugin: 'refused-demo' },
};
const ROW = (name) => `#servicesList .list-group-item[data-service-name="${name}"]`;
const NAV = '#sidebarSwitch [data-mode="plugin:sessions-demo/sessions"]';

/** Fake Consul with SERVICES, and service plugins read from the fixtures. */
function fakeConsul(g) {
  return g.js(`(function () {
    var S = ${JSON.stringify(SERVICES)};
    var c = MicroserviceManager.consulClient;
    c.testConnection = function () { return Promise.resolve({ ok: true, leader: '127.0.0.1:8300' }); };
    c.getServices = function () { var o = {}; Object.keys(S).forEach(function (n) { o[n] = []; }); return Promise.resolve(o); };
    c.getServiceDetail = function (name) {
      return Promise.resolve([{ Service: { Address: '127.0.0.1', Port: 50051, Meta: S[name] }, Checks: [] }]);
    };
    var P = MicroserviceManager.endo.plugins, offer = P.offerServicePlugins;
    P.offerServicePlugins = function (offers) {
      return offer((offers || []).map(function (o) {
        return Object.assign({}, o, { local: true, base: new URL(${JSON.stringify(FIX)} + o.folder + '/', document.baseURI).href });
      }));
    };
    return MicroserviceManager.addConsulConnection(${JSON.stringify(CONSUL)}).then(function () { return true; });
  })()`);
}

probe('GUI probe: ask to install a service\'s plugin', async (t) => {
  const g = await t.open({});
  await g.js('MicroserviceManager.endo.plugins.ready.then(function () { return true; })');
  t.check('the fake Consul connects', (await fakeConsul(g)) === true);
  t.check('its services are in the sidebar', await g.waitFor(() => g.visible(ROW('session-manager-demo')), 8000));
  const info = (id) => g.js(`(MicroserviceManager.endo.plugins.list().filter(function (p) { return p.id === ${JSON.stringify(id)}; })[0]) || null`);
  const modalShown = () => g.js("(function(){ var m = document.getElementById('servicePluginModal'); return !!m && m.classList.contains('show'); })()");
  // Bootstrap ignores a close while the popup is still sliding in.
  const modalSettled = async () => {
    await g.waitFor(modalShown, 8000);
    await g.waitFor(() => g.js("(function(){ var m = bootstrap.Modal.getInstance(document.getElementById('servicePluginModal')); return !!m && !m._isTransitioning; })()"), 5000);
  };
  const modalGone = () => g.js("!document.getElementById('servicePluginModal')");
  const barText = () => g.js("(function(){ var b = document.getElementById('servicePluginBar'); return b && !b.hidden ? b.textContent : ''; })()");
  t.check('sessions-demo waits (blocked)', ((await info('sessions-demo')) || {}).state === 'blocked', await info('sessions-demo'));

  // ---- Install
  await g.click(ROW('session-manager-demo'));
  t.check('clicking the service asks an administrator', await g.waitFor(modalShown, 8000));
  const body = await g.js("document.getElementById('servicePluginModal').textContent");
  t.check('the popup names the plugin, its service, what it adds and what it calls',
          /sessions-demo/.test(body) && /session-manager-demo/.test(body) && /a view in the nav rail \(Sessions\)/.test(body) && /Also calls/.test(body), body);
  await modalSettled();
  console.log('shot', await g.screenshot('service-plugin-ask').catch((e) => 'skipped: ' + e.message));
  await g.click('#servicePluginYes');
  t.check('Install: the plugin is active', await g.waitFor(async () => ((await info('sessions-demo')) || {}).state === 'active', 8000), await info('sessions-demo'));
  t.check('the popup is gone', await g.waitFor(modalGone, 3000));
  t.check('the allowance is kept for this PC', /sessions-demo@session-manager-demo/.test(await g.js("localStorage.getItem('mm_service_plugins_allowed') || ''")));
  t.check('its view is opened', await g.waitFor(() => g.js(`!!document.querySelector(${JSON.stringify(NAV + '.active')})`), 5000));

  // Back on the service: no popup, a bar with Open.
  await g.js("MicroserviceManager.switchMode('services'), true");
  await g.click(ROW('session-manager-demo'));
  t.check('an allowed plugin: the bar says what it adds, with Open', await g.waitFor(async () => /adds .*to the GUI/.test(await barText()), 5000), await barText());
  t.check('no popup for an allowed plugin', !(await modalShown()));
  await g.click('#servicePluginOpen');
  t.check('Open goes to its view', await g.waitFor(() => g.js(`!!document.querySelector(${JSON.stringify(NAV + '.active')})`), 5000));
  await g.js("MicroserviceManager.switchMode('services'), true");

  // ---- Not now
  await g.click(ROW('configuration-hub-demo'));
  t.check('another service with a plugin asks too', await g.waitFor(modalShown, 8000));
  await modalSettled();
  await g.click('#servicePluginNo');
  t.check('Not now: the popup closes', await g.waitFor(modalGone, 3000));
  t.check('Not now: the plugin stays off', ((await info('config-demo')) || {}).state === 'blocked', await info('config-demo'));
  t.check('Not now is remembered', /config-demo@configuration-hub-demo/.test(await g.js("localStorage.getItem('mm_service_plugins_declined') || ''")));
  t.check('the service shows as usual, with an Install button above it', await g.waitFor(() => g.visible('#servicePluginInstall'), 5000), await barText());
  await g.click(ROW('session-manager-demo'));
  await sleep(300);
  await g.click(ROW('configuration-hub-demo'));
  await sleep(1200);
  t.check('clicking it again does not ask again', !(await modalShown()));
  await g.click('#servicePluginInstall');
  t.check('Install... in the bar asks again', await g.waitFor(modalShown, 8000));
  await modalSettled();
  await g.click('#servicePluginYes');
  t.check('and installs it', await g.waitFor(async () => ((await info('config-demo')) || {}).state === 'active', 8000), await info('config-demo'));
  t.check('no longer remembered as declined', !/config-demo/.test(await g.js("localStorage.getItem('mm_service_plugins_declined') || ''")));
  await g.js("MicroserviceManager.switchMode('services'), true");

  // ---- Remove in Administrator -> Plugins: withdrawn, and opening the service asks again
  await g.click('#btnAdminTools');
  for (let i = 0; i < 5 && !(await g.visible('#pluginRemove-sessions-demo')); i++) {
    await g.waitForSelector('#btnAdminPlugins', 3000);
    await g.click('#btnAdminPlugins');
    await g.waitForSelector('#pluginRemove-sessions-demo', 1500);
  }
  t.check('an allowed service plugin has Remove', await g.visible('#pluginRemove-sessions-demo'));
  t.check('a service plugin not allowed has none', !(await g.js("!!document.getElementById('pluginRemove-refused-demo')")));
  await g.waitFor(() => g.js("(function(){ var m = bootstrap.Modal.getInstance(document.getElementById('pluginsModal')); return !!m && !m._isTransitioning; })()"), 5000);
  await g.click('#pluginRemove-sessions-demo');
  t.check('Remove asks first, saying the service offers it again',
          await g.waitFor(async () => /opening session-manager-demo offers it again/.test(await g.js("(document.querySelector('[data-plugin=\"sessions-demo\"]') || {}).textContent || ''")), 3000));
  await g.click('#pluginRemoveYes-sessions-demo');
  t.check('removed: the plugin is blocked again', await g.waitFor(async () => ((await info('sessions-demo')) || {}).state === 'blocked', 8000), await info('sessions-demo'));
  t.check('the allowance is gone', !/sessions-demo@/.test(await g.js("localStorage.getItem('mm_service_plugins_allowed') || ''")));
  t.check('its view left the nav rail', !(await g.js(`!!document.querySelector(${JSON.stringify(NAV)})`)));
  await g.waitFor(() => g.js("(function(){ var m = bootstrap.Modal.getInstance(document.getElementById('pluginsModal')); return !!m && !m._isTransitioning; })()"), 5000);
  await g.click('#pluginsModal .btn-close');
  await sleep(500);
  await g.js("MicroserviceManager.switchMode('services'), true");   // back from the Administrator tab
  await g.click(ROW('configuration-hub-demo'));
  await sleep(300);
  await g.click(ROW('session-manager-demo'));
  t.check('opening the service asks again', await g.waitFor(modalShown, 8000));
  await modalSettled();
  await g.click('#servicePluginNo');
  await g.waitFor(modalGone, 3000);

  // ---- a plugin that does not pass its checks is not offered
  await g.click(ROW('overreaching-demo'));
  await sleep(1500);
  t.check('a plugin that fails its checks: no popup', !(await modalShown()));
  t.check('it stays blocked', ((await info('refused-demo')) || {}).state === 'blocked', await info('refused-demo'));

  // ---- not an administrator: no popup, a note instead
  const u = await t.open({ query: { view: 'user' } });
  await u.js('MicroserviceManager.endo.plugins.ready.then(function () { return true; })');
  await u.js("localStorage.removeItem('mm_service_plugins_allowed'); true");
  t.check('(user view) the fake Consul connects', (await fakeConsul(u)) === true);
  await u.waitFor(() => u.visible(ROW('session-manager-demo')), 8000);
  await u.click(ROW('session-manager-demo'));
  t.check('(user view) a note that an administrator can turn it on',
          await u.waitFor(async () => /an administrator can turn it on/.test(await u.js("(document.getElementById('servicePluginBar') || {}).textContent || ''")), 8000));
  t.check('(user view) no popup', !(await u.js("!!document.getElementById('servicePluginModal')")));
});
