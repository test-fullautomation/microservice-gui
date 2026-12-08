/**
 * @fileoverview Bench Endoskeleton plugins (milestone M4): find, lint,
 * enable and apply plugin contributions.
 *
 * Where plugins come from:
 *   bundled    web/plugins/<id>/plugin.json, listed in web/plugins/index.json
 *   installed  <userData>/plugins/<id>/ (desktop app; wins over bundled)
 *   service    a Consul service with Meta.gui_plugin = <id>: plugin.json in
 *              the folder it serves over ServiceGui (Meta.gui, ADR-031).
 *              app.js offers these after every Consul refresh. Nothing is
 *              downloaded until an administrator allows the plugin on this
 *              PC; it runs only in frames and its ctx reaches only the
 *              service that delivered it. A service that leaves Consul takes
 *              its plugin off the screen until it comes back.
 *
 * A plugin is enabled unless the user turned it off (Administrator →
 * Plugins; stored per PC). An enabled plugin that passes the linter is
 * applied: its kinds are imported and registered in MM.endo.kinds, its
 * ribbon groups, navigators (tabs under the left pane), stage views and
 * commands appear. Turning it off removes all of that; tiles of its kinds
 * become "enable plugin X" placeholders when the bench recomposes.
 *
 * A contribution is implemented by an ES module of the plugin ("entry") or
 * by a view or action the shell already has ("shell"). Until frame
 * isolation (milestone M5), "frame" plugins run in the page.
 *
 * app.js passes what plugins may reach through init(hooks):
 *   actions      { name: fn }   shell actions for commands ("robotGen", ...)
 *   views        { name: { sidebar, content } }  shell views for navigators
 *   switchMode(mode), currentMode()
 *   fetchServiceFiles({ service, consulUrl, folder })  bring a service's
 *                folder up to date (resolves when done; failure is tolerated)
 *   consulServices()  [{ name, consulUrl }] the GUI sees now, for "service"
 *                settings (Configuration -> Plugins)
 */
(function () {
  'use strict';

  var MM = window.MicroserviceManager;
  MM.endo = MM.endo || {};

  var DISABLED_KEY = 'mm_plugins_disabled';
  // Bundled plugins that start turned off (index.json "off") and that the user turned on.
  var ENABLED_KEY = 'mm_plugins_enabled';
  var defaultOff = new Set();
  var SERVICE_DECLINED_KEY = 'mm_service_plugins_declined';   // "Not now" in the ask-on-click popup, per PC
  var SERVICE_ALLOWED_KEY = 'mm_service_plugins_allowed';   // "<id>@<service>@<consul>", per PC
  var SETTINGS_KEY = 'mm_plugin_settings';                    // { "<id>": { key: value } }, per user on this PC
  // What a service may offer, checked before anything is stored or put in a
  // selector: the plugin id as plugin.schema.json has it, a Consul name as
  // binds.uses has it.
  var PLUGIN_ID = /^[a-z0-9][a-z0-9-]*$/;
  var SERVICE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
  var SCHEMA_URL = 'js/endo/contract/plugin.schema.json';
  var PANEL = { user: 'ribbonUser', dev: 'ribbonDev', admin: 'ribbonAdmin' };

  var hooks = { actions: {}, views: {}, switchMode: function () {}, currentMode: function () { return ''; },
                fetchServiceFiles: function () { return Promise.resolve(false); },
                consulServices: function () { return []; } };
  var pluginSchema = null;
  var plugins = [];          // { id, manifest, base, source, state, issues, error, applied }
  var listeners = [];
  var readyResolve;
  var ready = new Promise(function (res) { readyResolve = res; });
  var viewInstances = {};    // mode -> { sidebar, content } instances of entry views

  function esc(s) { return MM.endo.util.esc(s); }
  /** A value for a quoted attribute selector: ids come from plugin.json and Consul. */
  function cssEsc(s) { return (window.CSS && CSS.escape) ? CSS.escape(String(s)) : String(s).replace(/["\\]/g, '\\$&'); }
  function C() { return window.EndoContract; }

  // ------------------------------------------------------------ state

  function disabledSet() {
    try { return new Set(JSON.parse(localStorage.getItem(DISABLED_KEY) || '[]')); } catch (e) { return new Set(); }
  }
  function saveDisabled(set) {
    try { localStorage.setItem(DISABLED_KEY, JSON.stringify(Array.from(set).sort())); } catch (e) { /* storage unavailable */ }
  }
  function enabledSet() {
    try { return new Set(JSON.parse(localStorage.getItem(ENABLED_KEY) || '[]')); } catch (e) { return new Set(); }
  }
  function saveEnabled(set) {
    try { localStorage.setItem(ENABLED_KEY, JSON.stringify(Array.from(set).sort())); } catch (e) { /* storage unavailable */ }
  }
  /** Turned off on this PC, or a bundled plugin that starts off and was never turned on. */
  function isOff(p) {
    if (disabledSet().has(p.id)) return true;
    return p.source === 'bundled' && defaultOff.has(p.id) && !enabledSet().has(p.id);
  }
  function allowedSet() {
    try { return new Set(JSON.parse(localStorage.getItem(SERVICE_ALLOWED_KEY) || '[]')); } catch (e) { return new Set(); }
  }
  function saveAllowed(set) {
    try { localStorage.setItem(SERVICE_ALLOWED_KEY, JSON.stringify(Array.from(set).sort())); } catch (e) { /* storage unavailable */ }
  }
  /** The Consul a service is registered in, so the same names in two clusters are two publishers. */
  function consulOf(url) { return String(url || '').trim().toLowerCase().replace(/\/+$/, ''); }
  function publisher(service, consulUrl) { return service + '@' + consulOf(consulUrl); }
  function serviceKey(p) { return p.id + '@' + publisher(p.service, p.consulUrl); }
  /** Ends whatever load of p is under way: its result is no longer applied. */
  function invalidate(p) { p.gen = (p.gen || 0) + 1; }
  function byId(id) { return plugins.filter(function (p) { return p.id === id; })[0] || null; }
  function isActive(p) { return !!p && p.state === 'active'; }

  function notify(what) {
    listeners.forEach(function (fn) { try { fn(what); } catch (e) { console.warn('[plugins] listener:', e); } });
  }

  // ------------------------------------------------------------ discovery

  function fetchJson(url) {
    return fetch(url, { cache: 'no-store' }).then(function (r) {
      if (!r.ok) throw new Error('HTTP ' + r.status + ' for ' + url);
      return r.text();
    }).then(function (t) { return JSON.parse(t.replace(/^﻿/, '')); });
  }

  function discover() {
    var bundledBase = new URL('plugins/', document.baseURI).href;
    var bundled = fetchJson(bundledBase + 'index.json').then(function (idx) {
      defaultOff = new Set(Array.isArray(idx.off) ? idx.off : []);
      return Promise.all((idx.plugins || []).map(function (id) {
        var base = bundledBase + id + '/';
        return fetchJson(base + 'plugin.json').then(function (m) {
          return { id: id, manifest: m, base: base, source: 'bundled' };
        }, function (e) {
          return { id: id, manifest: null, base: base, source: 'bundled', error: e.message };
        });
      }));
    }).catch(function (e) {
      console.warn('[plugins] no bundled plugin index:', e.message);
      return [];
    });
    var installed = Promise.resolve().then(function () {
      var api = window.electronAPI;
      if (!api || typeof api.listInstalledPlugins !== 'function') return [];
      return (api.listInstalledPlugins() || []).map(function (e) {
        return { id: e.id, manifest: e.manifest || null, base: e.base, source: 'installed', error: e.error };
      });
    }).catch(function () { return []; });
    return Promise.all([bundled, installed]).then(function (r) {
      var out = {};
      r[0].concat(r[1]).forEach(function (p) {   // installed wins
        if (out[p.id] && p.source === 'installed') p.replacesBundled = true;
        out[p.id] = p;
      });
      return Object.keys(out).map(function (k) { return out[k]; });
    });
  }

  var windowRecords = {};   // id -> { allowed, loaded, error } from the main process

  /** A window plugin's standing with the main process: null when it may run. */
  function windowBlock(p) {
    if (!window.electronAPI || typeof window.electronAPI.openPlugin !== 'function') {
      return { state: 'unavailable', error: 'needs the desktop app (its own window)' };
    }
    var rec = windowRecords[p.id];
    if (!rec) return { state: 'error', error: 'the main process did not find it' };
    if (!rec.allowed) return { state: 'blocked', error: 'not on the window-plugin allow-list: allow it here to let it start processes' };
    if (!rec.loaded) return { state: 'error', error: rec.error || 'its main module did not load' };
    return null;
  }

  /** Lint and decide each plugin's state before anything is applied. */
  function assess(list, schema) {
    list.forEach(function (p) {
      p.issues = [];
      p.error = p.error || '';
      if (!p.manifest) { p.state = 'error'; return; }
      p.issues = C().lintPlugin(p.manifest, { schema: schema });
      if (p.manifest.plugin && p.manifest.plugin !== p.id) {
        p.issues.push({ rule: 'S', severity: 'error', component: p.id, path: 'plugin',
                        message: 'must match the folder name "' + p.id + '"' });
      }
      if (C().hasErrors(p.issues)) { p.state = 'refused'; return; }
      if (p.manifest.isolation === 'window') {
        var block = windowBlock(p);
        if (block) { p.state = block.state; p.error = block.error; return; }
      }
      p.state = isOff(p) ? 'disabled' : 'pending';
    });
  }

  // ------------------------------------------------------------ service plugins

  /**
   * The plugins the connected services deliver, as app.js sees them after a
   * Consul refresh: [{ plugin, service, consulUrl, folder, base, local }].
   * `base` is the folder's URL; `local` means its files are already in place
   * (copied by hand, a test fixture) and nothing is fetched. The list is the
   * whole truth each time: a service missing from it has left Consul.
   */
  function offerServicePlugins(offers) {
    return ready.then(function () {
      var seen = Object.create(null);
      var seenConflict = Object.create(null);
      var changed = false;
      var start = [];
      var present = Object.create(null);    // every publisher in this offer, by serviceKey
      (offers || []).forEach(function (o) {
        if (o && o.plugin && o.service) present[o.plugin + '@' + publisher(o.service, o.consulUrl)] = true;
      });
      (offers || []).forEach(function (o) {
        if (!o || !o.plugin || !o.service || !o.folder) return;
        var id = String(o.plugin), service = String(o.service);
        if (!PLUGIN_ID.test(id) || !SERVICE_NAME.test(service)) {
          console.warn('[plugins] ignored an offer with an invalid plugin id or service name:', id, service);
          return;
        }
        var key = id + '@' + publisher(service, o.consulUrl);
        if (seen[key]) return;
        seen[key] = true;
        var p = byId(id);
        if (p && p.source === 'service' && !p.conflict && !present[serviceKey(p)] &&
            publisher(p.service, p.consulUrl) !== publisher(service, o.consulUrl)) {
          // Its old publisher is gone and another one offers the id: a new
          // publisher, so a new allowance (serviceKey), never the old one.
          invalidate(p);
          removeAll(p);
          p.service = service;
          p.consulUrl = o.consulUrl || '';
          p.manifest = null;
          p.issues = [];
          p.state = 'offline';
          changed = true;
        }
        var clash = p && (p.source !== 'service' ? 'the id is taken by the ' + p.source + ' plugin "' + id + '"'
          : (publisher(p.service, p.consulUrl) !== publisher(service, o.consulUrl)
            ? 'the id is already delivered by the service "' + p.service + '"' +
              (consulOf(p.consulUrl) !== consulOf(o.consulUrl) ? ' in ' + (p.consulUrl || 'the default Consul') : '')
            : ''));
        if (clash) {
          var cid = key;
          seenConflict[cid] = true;
          if (!byId(cid)) {
            plugins.push({ id: cid, source: 'service', service: service, consulUrl: o.consulUrl || '', folder: o.folder,
                           conflict: true, manifest: null, issues: [], state: 'refused', error: clash });
            changed = true;
          }
          return;
        }
        if (!p) {
          p = { id: id, source: 'service', service: service, consulUrl: o.consulUrl || '', folder: o.folder,
                manifest: null, issues: [], state: 'offline', error: '', gen: 0 };
          plugins.push(p);
        } else if (p.state !== 'offline' && (p.folder !== o.folder || p.base !== o.base)) {
          // Meta.gui changed under a registered service: drop what the old
          // folder contributed and load the new one from scratch.
          invalidate(p);
          removeAll(p);
          p.manifest = null;
          p.issues = [];
          p.state = 'offline';
          changed = true;
        }
        p.folder = o.folder;
        p.base = o.base;
        p.local = !!o.local;
        if (p.state === 'offline') start.push(p);       // new, back in Consul, or a new folder
      });
      plugins.slice().forEach(function (p) {
        if (p.source !== 'service') return;
        if (p.conflict) {
          if (!seenConflict[p.id]) { plugins.splice(plugins.indexOf(p), 1); changed = true; }
          return;
        }
        if (!seen[serviceKey(p)] && p.state !== 'offline') {
          invalidate(p);
          removeAll(p);
          p.state = 'offline';
          p.error = 'the service "' + p.service + '" is not registered in Consul';
          changed = true;
        }
      });
      return Promise.all(start.map(startService)).then(function () {
        if (!changed && !start.length) return;
        renderManager();                      // an open Plugins dialog shows the change
        notify({ services: true });
      });
    });
  }

  /** Allowed: fetch the folder, read and lint plugin.json, apply. Not allowed: wait, download nothing. */
  function startService(p) {
    if (!allowedSet().has(serviceKey(p))) {
      p.state = 'blocked';
      p.error = 'delivered by the service "' + p.service + '": allow it to download and run it';
      return Promise.resolve();
    }
    invalidate(p);
    var gen = p.gen;
    var key = serviceKey(p);
    // Withdrawn, offline, moved to another folder or publisher, or started
    // again while this load ran: its result is not applied.
    function stale() { return p.gen !== gen || serviceKey(p) !== key || !allowedSet().has(key); }
    p.state = 'loading';
    p.error = '';
    var files = p.local ? Promise.resolve()
      : Promise.resolve().then(function () {
        return hooks.fetchServiceFiles({ service: p.service, consulUrl: p.consulUrl, folder: p.folder });
      });
    return files.catch(function () { /* the copy on disk may still do */ })
      .then(function () { return stale() ? null : fetchJson(p.base + 'plugin.json'); })
      .then(function (m) {
        if (stale()) return;
        p.manifest = m;
        p.issues = C().lintPlugin(m, { schema: pluginSchema, source: 'service' });
        if (m && m.plugin !== p.id) {
          p.issues.push({ rule: 'S', severity: 'error', component: p.id, path: 'plugin',
                          message: 'must match the service\'s Meta.gui_plugin "' + p.id + '"' });
        }
        if (C().hasErrors(p.issues)) { p.state = 'refused'; return; }
        if (disabledSet().has(p.id)) { p.state = 'disabled'; return; }
        return apply(p, stale);
      }, function (e) {
        if (stale()) return;
        p.manifest = null;
        p.state = 'error';
        p.error = 'no readable plugin.json in ' + p.folder + ': ' + e.message;
      });
  }

  function setServiceAllowed(p, allowed) {
    if (p.conflict) return Promise.resolve(false);
    var set = allowedSet();
    if (allowed) set.add(serviceKey(p)); else set.delete(serviceKey(p));
    saveAllowed(set);
    if (!allowed) {
      invalidate(p);
      removeAll(p);
      if (p.state !== 'offline') {
        p.state = 'blocked';
        p.error = 'delivered by the service "' + p.service + '": allow it to download and run it';
      }
      notify({ plugin: p.id, enabled: false });
      return Promise.resolve(false);
    }
    if (p.state === 'offline') return Promise.resolve(false);
    return startService(p).then(function () {
      notify({ plugin: p.id, enabled: p.state === 'active' });
      return p.state === 'active';
    });
  }

  /** Allow or block a window plugin (the main process owns the list) or a service's plugin (this PC). */
  function setAllowed(id, allowed) {
    var p = byId(id);
    if (p && p.source === 'service') return setServiceAllowed(p, allowed);
    var api = window.electronAPI;
    if (!p || !api || typeof api.setWindowPluginAllowed !== 'function') return Promise.resolve(false);
    return api.setWindowPluginAllowed(id, allowed).then(function (res) {
      windowRecords = {};
      ((res && res.plugins) || []).forEach(function (r) { windowRecords[r.id] = r; });
      var block = windowBlock(p);
      if (block) {
        removeAll(p);
        p.state = block.state;
        p.error = block.error;
        notify({ plugin: id, enabled: false });
        return false;
      }
      p.error = '';
      if (disabledSet().has(id)) { p.state = 'disabled'; return true; }
      return apply(p).then(function () {
        notify({ plugin: id, enabled: p.state === 'active' });
        return p.state === 'active';
      });
    });
  }

  // ------------------------------------------------------------ apply / remove

  function contrib(p, point) {
    var c = (p.manifest && p.manifest.contributes) || {};
    return Array.isArray(c[point]) ? c[point] : [];
  }

  /**
   * Run one entry of a plugin in a sandboxed frame (frame-host.js): its own
   * process, no DOM of the shell, ctx over a port. fn: render | mount | run.
   */
  function inFrame(p, el, entry, fn, args, ctx, label, selection, onReveal, onEdit, onBreakpoint) {
    el.classList.add('endo-frame-body');
    return MM.endo.frames.create(el, {
      mode: 'module', base: p.base, entry: entry, fn: fn, args: args || [], ctx: ctx,
      label: label || ((p.manifest && p.manifest.title) || p.id), selection: selection, onReveal: onReveal, onEdit: onEdit,
      onBreakpoint: onBreakpoint,
      // Tiles fill their cell; drawer, dock and views take the content's height.
      autoHeight: fn !== 'render' || !(args && args[0] && args[0].kind)
    });
  }

  /** The instance shape shells expect, calling through the (restartable) frame handle. */
  function frameInstance(h, extraDestroy) {
    return {
      suspend: function () { h.suspend(); },
      resume: function () { h.resume(); },
      destroy: function () { if (extraDestroy) extraDestroy(); h.destroy(); }
    };
  }

  /**
   * Kinds first (they must exist before tiles render), then the rest.
   * `stale` (a service's plugin): true once the load this belongs to was
   * overtaken; checked again after the modules arrive.
   */
  function apply(p, stale) {
    p.state = 'loading';
    p.error = '';
    var kinds = contrib(p, 'kinds');
    // Check that every kind's module graph can be shipped before registering.
    return Promise.all(kinds.map(function (k) {
      return MM.endo.frames.loadModules(p.base, k.entry).then(function () { return k; });
    })).then(function (loaded) {
      if (stale && stale()) return;
      loaded.forEach(function (k) {
        MM.endo.kinds[k.kind] = {
          plugin: p.id,
          render: function (el, tile, ctx) {
            // The using component's ctx: the kind gets no more than it (R1).
            return frameInstance(inFrame(p, el, k.entry, 'render', [tile], ctx, k.kind + ' (' + p.manifest.title + ')'));
          }
        };
      });
      applyRibbon(p);
      applyNavigators(p);
      p.state = 'active';
    }).catch(function (e) {
      if (stale && stale()) return;
      removeAll(p);
      p.state = 'error';
      p.error = e.message || String(e);
      console.warn('[plugins] ' + p.id + ' failed to load:', e);
    });
  }

  function removeAll(p) {
    contrib(p, 'kinds').forEach(function (k) {
      if (MM.endo.kinds[k.kind] && MM.endo.kinds[k.kind].plugin === p.id) delete MM.endo.kinds[k.kind];
    });
    document.querySelectorAll('[data-endo-plugin="' + cssEsc(p.id) + '"]').forEach(function (el) { el.remove(); });
    // Groups a plugin created and no other plugin still uses.
    document.querySelectorAll('#ribbon .ribbon-group.endo-plugin-group').forEach(function (g) {
      if (!g.querySelector('.ribbon-btn')) g.remove();
    });
    contrib(p, 'navigators').concat(contrib(p, 'stage.views')).forEach(function (e) {
      var mode = modeFor(p, e);
      if (viewInstances[mode]) {
        ['sidebar', 'content'].forEach(function (k) {
          var inst = viewInstances[mode][k];
          if (inst && inst.destroy) { try { inst.destroy(); } catch (x) { /* keep going */ } }
        });
        delete viewInstances[mode];
      }
      if (hooks.currentMode() === mode) hooks.switchMode('services');
    });
  }

  // ---- ribbon groups: join a group of the same name, or add one

  function groupLabel(g) {
    var l = g.querySelector('.ribbon-group-label');
    return l ? l.textContent.trim().toLowerCase() : '';
  }

  function applyRibbon(p) {
    var cmds = {};
    contrib(p, 'commands').forEach(function (c) { cmds[c.id] = c; });
    contrib(p, 'ribbon.groups').forEach(function (g) {
      var panel = document.getElementById(PANEL[g.tab]);
      if (!panel) return;
      var group = Array.prototype.filter.call(panel.querySelectorAll(':scope > .ribbon-group'), function (el) {
        return !el.classList.contains('endo-contrib') && groupLabel(el) === g.group.toLowerCase();
      })[0];
      if (!group) {
        group = document.createElement('div');
        group.className = 'ribbon-group endo-plugin-group';
        group.innerHTML = '<div class="ribbon-group-items"></div><div class="ribbon-group-label">' + esc(g.group) + '</div>';
        var grow = panel.querySelector(':scope > .ribbon-group-grow');
        panel.insertBefore(group, grow || null);
      }
      var items = group.querySelector('.ribbon-group-items');
      // Keep the plugins' order (index.json, then installed) in a shared
      // group, also when a plugin is turned back on later.
      var myIndex = plugins.indexOf(p);
      var before = Array.prototype.filter.call(items.querySelectorAll('[data-endo-plugin]'), function (el) {
        return plugins.indexOf(byId(el.getAttribute('data-endo-plugin'))) > myIndex;
      })[0] || null;
      g.commands.forEach(function (rc) {
        var b = document.createElement('button');
        b.type = 'button';
        b.className = 'ribbon-btn';
        b.id = 'plugin-' + rc.id.replace(/[^A-Za-z0-9-]/g, '-');
        b.setAttribute('data-endo-plugin', p.id);
        b.setAttribute('data-endo-command', rc.id);
        b.title = rc.title || (cmds[rc.id] && cmds[rc.id].title) || rc.label;
        b.innerHTML = '<i class="bi bi-' + esc(rc.icon || 'puzzle') + '"></i><span>' + esc(rc.label) + '</span>';
        b.addEventListener('click', function () { run(rc.id).catch(function () { /* reported by run() */ }); });
        items.insertBefore(b, before);
      });
    });
  }

  // ---- navigators (tabs under the left pane) and stage views

  function modeFor(p, e) { return e.shell || ('plugin:' + p.id + '/' + e.id); }

  function applyNavigators(p) {
    var group = document.querySelector('#sidebarSwitch .sidebar-switch-group');
    contrib(p, 'navigators').forEach(function (nav) {
      var mode = modeFor(p, nav);
      if (nav.shell && !hooks.views[nav.shell]) {
        console.warn('[plugins] ' + p.id + ': the shell has no view "' + nav.shell + '"');
        return;
      }
      if (!nav.shell) ensureViewContainers(p, nav, mode);
      if (!group) return;
      var b = document.createElement('button');
      b.type = 'button';
      b.className = 'sidebar-switch-tab';
      b.id = 'sidebarSwitch-' + mode.replace(/[^A-Za-z0-9-]/g, '-');
      b.setAttribute('role', 'tab');
      b.setAttribute('aria-selected', 'false');
      b.setAttribute('data-mode', mode);
      b.setAttribute('data-endo-plugin', p.id);
      // Who sees the tab (app.js _viewAllows, style.css): the developer view unless the plugin says.
      b.setAttribute('data-role', nav.role || 'dev');
      b.title = nav.title;
      b.innerHTML = '<i class="bi bi-' + esc(nav.icon || 'puzzle') + '"></i><span>' + esc(nav.title) + '</span>';
      b.addEventListener('click', function () { hooks.switchMode(mode); });
      var myIndex = plugins.indexOf(p);
      var before = Array.prototype.filter.call(group.querySelectorAll('[data-endo-plugin]'), function (el) {
        return plugins.indexOf(byId(el.getAttribute('data-endo-plugin'))) > myIndex;
      })[0] || null;
      group.insertBefore(b, before);
    });
    // A stage view without a navigator of the same id gets containers too.
    contrib(p, 'stage.views').forEach(function (v) {
      if (!v.shell) ensureViewContainers(p, v, modeFor(p, v));
    });
  }

  function ensureViewContainers(p, entry, mode) {
    if (document.querySelector('[data-endo-mode="' + cssEsc(mode) + '"]')) return;
    var aside = document.querySelector('.app-sidebar');
    // The view tabs live in the nav rail, outside the left pane; if a page
    // still has them at the pane's foot, the pane goes above them.
    var sw = document.getElementById('sidebarSwitch');
    var side = document.createElement('div');
    side.className = 'sidebar-mode';
    side.setAttribute('data-endo-mode', mode);
    side.setAttribute('data-endo-plugin', p.id);
    side.innerHTML = '<div class="sidebar-content"></div>';
    if (aside) aside.insertBefore(side, sw && sw.parentNode === aside ? sw : null);
    var main = document.querySelector('.app-content');
    var content = document.createElement('div');
    content.style.display = 'none';
    content.setAttribute('data-endo-mode', mode);
    content.setAttribute('data-endo-plugin', p.id);
    if (main) main.appendChild(content);
  }

  /** app.js calls this on every view change: mount, resume or suspend entry views (R5). */
  function modeChanged(mode) {
    Object.keys(viewInstances).forEach(function (m) {
      if (m === mode) return;
      ['sidebar', 'content'].forEach(function (k) {
        var inst = viewInstances[m][k];
        if (inst && inst.suspend) { try { inst.suspend(); } catch (e) { /* keep going */ } }
      });
    });
    if (!/^plugin:/.test(mode)) return;
    var m = /^plugin:([^/]+)\/(.+)$/.exec(mode);
    var p = m && byId(m[1]);
    if (!isActive(p)) return;
    var nav = contrib(p, 'navigators').filter(function (e) { return e.id === m[2] && !e.shell; })[0];
    var view = contrib(p, 'stage.views').filter(function (e) { return e.id === m[2] && !e.shell; })[0];
    var slot = viewInstances[mode] = viewInstances[mode] || {};
    var side = document.querySelector('.sidebar-mode[data-endo-mode="' + cssEsc(mode) + '"] .sidebar-content');
    var content = document.querySelector('.app-content > [data-endo-mode="' + cssEsc(mode) + '"]');
    // The navigator and its stage view are two frames: what one reveals
    // (ctx.reveal(target), plain data) becomes the other's selection
    // (ctx.selection() / ctx.onSelection), e.g. the item clicked in a list.
    var handles = slot.handles = slot.handles || {};
    var other = { sidebar: 'content', content: 'sidebar' };
    [['sidebar', nav, side], ['content', view, content]].forEach(function (t) {
      var key = t[0], spec = t[1], el = t[2];
      if (!spec || !el) return;
      if (slot[key]) { slot[key].resume(); return; }
      var onReveal = function (target) {
        slot.selection = target;
        var h = handles[other[key]];
        if (h) h.setSelection(target);
      };
      handles[key] = inFrame(p, el, spec.entry, 'mount', [], pluginCtx(p), spec.title + ' (' + p.manifest.title + ')',
                             slot.selection || null, onReveal);
      slot[key] = frameInstance(handles[key]);
    });
  }

  // ------------------------------------------------------------ commands

  /**
   * A plugin's own ctx: its declared capabilities and settings; bound to the
   * service that delivered it, or to the service its binds.service setting
   * names (Configuration -> Plugins).
   */
  function pluginCtx(p) {
    var b = p.manifest.binds || {};
    var settings = settingsOf(p);
    var head = { component: 'plugin.' + p.id, title: p.manifest.title, requires: p.manifest.requires || {} };
    if (p.source === 'service') {
      return MM.endo.makeCtx(Object.assign(head, { binds: { consul: p.service, grpc: b.grpc || [], uses: b.uses || [] } }),
                             { base: p.base, consulName: p.service, consulUrl: p.consulUrl, settings: settings });
    }
    if (b.service) {
      var name = String(settings[b.service] || '');
      var def = settingDefs(p).filter(function (s) { return s.key === b.service; })[0];
      return MM.endo.makeCtx(Object.assign(head, { binds: { consul: name, grpc: b.grpc || [], uses: b.uses || [] } }),
                             { base: p.base, consulName: name, consulUrl: consulUrlOf(name), settings: settings,
                               unboundText: 'no service chosen: pick one under Configuration -> Plugins -> ' +
                                 p.manifest.title + ' -> ' + ((def && def.title) || b.service) });
    }
    return MM.endo.makeCtx(Object.assign(head, { binds: { consul: '' } }), { base: p.base, settings: settings });
  }

  // ------------------------------------------------------------ settings (Configuration -> Plugins)

  function settingDefs(p) {
    return contrib(p, 'settings').filter(function (s) { return s && typeof s.key === 'string' && s.type; });
  }
  function storedSettings() {
    try {
      var o = JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}');
      return o && typeof o === 'object' && !Array.isArray(o) ? o : {};
    } catch (e) { return {}; }
  }
  function validSetting(s, v) {
    if (s.type === 'boolean') return typeof v === 'boolean';
    if (s.type === 'number') return typeof v === 'number' && isFinite(v);
    if (typeof v !== 'string') return false;
    if (s.type === 'choice') return (s.choices || []).indexOf(v) >= 0;
    if (s.type === 'service') return v === '' || SERVICE_NAME.test(v);
    return true;
  }
  function defaultSetting(s) {
    if (s['default'] !== undefined && validSetting(s, s['default'])) return s['default'];
    if (s.type === 'boolean') return false;
    if (s.type === 'number') return 0;
    if (s.type === 'choice') return (s.choices || [])[0] || '';
    return '';
  }
  /** Every setting of the plugin: what the user set, else its default. */
  function settingsOf(p) {
    var own = storedSettings()[p.id] || {};
    var out = {};
    settingDefs(p).forEach(function (s) {
      out[s.key] = Object.prototype.hasOwnProperty.call(own, s.key) && validSetting(s, own[s.key]) ? own[s.key] : defaultSetting(s);
    });
    return out;
  }
  /** The Consul a service name is found in now ('' = the default one). */
  function consulUrlOf(name) {
    var hit = (hooks.consulServices() || []).filter(function (s) { return s && s.name === name; })[0];
    return (hit && hit.consulUrl) || '';
  }

  /** Load an active plugin again (its frames get a new ctx), keeping the view the user is on. */
  function reload(p) {
    if (!isActive(p)) return Promise.resolve();
    var mode = hooks.currentMode();
    removeAll(p);
    return apply(p).then(function () {
      if (isActive(p) && mode.indexOf('plugin:' + p.id + '/') === 0) hooks.switchMode(mode);
    });
  }

  /** Set one setting (validated against its definition); an active plugin is loaded again. */
  function setSetting(id, key, value) {
    var p = byId(id);
    var s = p && p.manifest && settingDefs(p).filter(function (d) { return d.key === key; })[0];
    if (!s || !validSetting(s, value)) return Promise.resolve(false);
    var all = storedSettings();
    var own = all[id] = (all[id] && typeof all[id] === 'object') ? all[id] : {};
    if (settingsOf(p)[key] === value && Object.prototype.hasOwnProperty.call(own, key)) return Promise.resolve(true);
    own[key] = value;
    try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(all)); } catch (e) { return Promise.resolve(false); }
    return reload(p).then(function () {
      notify({ plugin: id, settings: key });
      return true;
    });
  }

  /** Plugins that have settings and can run here. */
  function withSettings() {
    return plugins.filter(function (p) {
      return p.manifest && settingDefs(p).length && p.state !== 'refused' && p.state !== 'unavailable';
    });
  }

  /** Plugins without settings, for the list under them: every plugin the GUI knows, by title. */
  function withoutSettings() {
    var has = withSettings();
    return plugins.filter(function (p) { return has.indexOf(p) < 0; }).slice().sort(function (a, b) {
      var ta = ((a.manifest && a.manifest.title) || a.id).toLowerCase(), tb = ((b.manifest && b.manifest.title) || b.id).toLowerCase();
      return ta < tb ? -1 : ta > tb ? 1 : 0;
    });
  }

  function withoutSettingsHtml() {
    var rest = withoutSettings();
    if (!rest.length) return '';
    return '<div class="plugin-settings-none mt-3"><div class="fw-semibold small mb-1">No settings</div>' +
      '<ul class="list-unstyled small mb-0">' + rest.map(function (p) {
        var source = p.source === 'service' ? 'from ' + p.service : p.source;
        return '<li data-plugin="' + esc(p.id) + '"><span>' + esc((p.manifest && p.manifest.title) || p.id) + '</span>' +
          ' <span class="text-body-secondary">&middot; ' + esc(STATE_TEXT[p.state] || p.state) + ' &middot; ' + esc(source) + '</span></li>';
      }).join('') + '</ul>' +
      '<div class="form-text">Turn plugins on or off under Administrator &rarr; Plugins.</div></div>';
  }

  /** The Plugins pane of Configuration: the settings of each plugin that has any (they apply at once), then the others. */
  function renderSettings(box) {
    if (!box) return;
    var list = withSettings();
    if (!list.length) { box.innerHTML = '<div class="form-text">No plugin has settings.</div>' + withoutSettingsHtml(); return; }
    var names = {};
    (hooks.consulServices() || []).forEach(function (s) { if (s && s.name) names[s.name] = true; });
    var dl = '<datalist id="pluginSettingServices">' + Object.keys(names).sort().map(function (n) {
      return '<option value="' + esc(n) + '"></option>';
    }).join('') + '</datalist>';
    box.innerHTML = dl + list.map(function (p) {
      var vals = settingsOf(p);
      var bound = (p.manifest.binds || {}).service;
      var note = p.state === 'active' ? '' : ' <span class="text-body-secondary small">(' + esc(STATE_TEXT[p.state] || p.state) + ')</span>';
      return '<div class="plugin-settings card card-body p-2 mb-2" data-plugin="' + esc(p.id) + '">' +
        '<div class="fw-semibold mb-1">' + esc(p.manifest.title) + note + '</div>' +
        settingDefs(p).map(function (s) {
          var id = 'pluginSetting-' + p.id + '-' + s.key;
          var v = vals[s.key];
          var help = (s.description ? esc(s.description) : '') +
            (s.key === bound && p.source !== 'service' ? (s.description ? ' ' : '') + 'Its calls go to this service.' : '');
          var helpHtml = help ? '<div class="form-text">' + help + '</div>' : '';
          var attrs = ' id="' + esc(id) + '" data-plugin-setting="' + esc(s.key) + '"';
          if (s.type === 'boolean') {
            return '<div class="form-check mb-2"><input class="form-check-input" type="checkbox"' + attrs + (v ? ' checked' : '') + '>' +
              '<label class="form-check-label" for="' + esc(id) + '">' + esc(s.title) + '</label>' + helpHtml + '</div>';
          }
          var input = s.type === 'choice'
            ? '<select class="form-select form-select-sm"' + attrs + '>' + (s.choices || []).map(function (c) {
                return '<option value="' + esc(c) + '"' + (c === v ? ' selected' : '') + '>' + esc(c) + '</option>';
              }).join('') + '</select>'
            : '<input class="form-control form-control-sm" type="' + (s.type === 'number' ? 'number' : 'text') + '"' + attrs +
              (s.type === 'service' ? ' list="pluginSettingServices" placeholder="Consul service name" autocomplete="off" spellcheck="false"' : '') +
              ' value="' + esc(String(v)) + '">';
          return '<div class="mb-2"><label class="form-label small mb-1" for="' + esc(id) + '">' + esc(s.title) + '</label>' +
            input + helpHtml + '</div>';
        }).join('') + '</div>';
    }).join('') + withoutSettingsHtml();
    box.querySelectorAll('[data-plugin-setting]').forEach(function (inp) {
      inp.addEventListener('change', function () {
        var id = inp.closest('.plugin-settings').getAttribute('data-plugin');
        var key = inp.getAttribute('data-plugin-setting');
        var p = byId(id);
        var s = p && settingDefs(p).filter(function (d) { return d.key === key; })[0];
        if (!s) return;
        var v = s.type === 'boolean' ? inp.checked : s.type === 'number' ? Number(inp.value) : String(inp.value).trim();
        setSetting(id, key, v).then(function (ok) {
          if (ok) {
            inp.classList.remove('is-invalid');
            if (MM.showToast) MM.showToast(p.manifest.title, s.title + ' set' + (isActive(p) ? '; the plugin was loaded again.' : '.'), 'success');
          } else {
            inp.classList.add('is-invalid');
            if (MM.showToast) MM.showToast(p.manifest.title, s.title + ': ' + (s.type === 'service' ? 'not a Consul service name' : 'not a valid value'), 'warning');
          }
        });
      });
    });
  }

  function findCommand(id) {
    for (var i = 0; i < plugins.length; i++) {
      var p = plugins[i];
      if (!isActive(p)) continue;
      var c = contrib(p, 'commands').filter(function (x) { return x.id === id; })[0];
      if (c) return { plugin: p, command: c };
    }
    return null;
  }

  /** Run a plugin command by id. Resolves when the command has run. */
  function run(id) {
    var hit = findCommand(id);
    if (!hit) return Promise.reject(new Error('No active plugin provides the command "' + id + '"'));
    var p = hit.plugin, c = hit.command;
    var fail = function (e) {
      if (MM.showToast) MM.showToast(p.manifest.title, (c.title || id) + ' failed: ' + (e.message || e), 'danger');
      throw e;
    };
    if (c.entry) {
      // A short-lived, invisible frame: run(ctx) and gone.
      var holder = document.createElement('div');
      holder.className = 'endo-frame-command';
      holder.hidden = true;
      document.body.appendChild(holder);
      var h = inFrame(p, holder, c.entry, 'run', [], pluginCtx(p), c.title + ' (' + p.manifest.title + ')');
      var done = function () { h.destroy(); holder.remove(); };
      return h.ready.then(function (result) { done(); return result; }, function (e) { done(); return fail(e); });
    }
    if (c.window) {
      return window.electronAPI.openPlugin(p.id, {}).then(function (r) {
        if (!r || !r.ok) throw new Error((r && r.error) || 'the window did not open');
        return r;
      }).catch(fail);
    }
    var action = hooks.actions[c.shell];
    if (typeof action !== 'function') return fail(new Error('the shell has no action "' + c.shell + '"'));
    return Promise.resolve().then(function () { return action(); }).catch(fail);
  }

  // ------------------------------------------------------------ public queries

  /** Kinds of active plugins, for the linter: kind -> { plugin, schema, needs }. */
  function kindInfo() {
    var out = {};
    plugins.forEach(function (p) {
      if (!isActive(p)) return;
      contrib(p, 'kinds').forEach(function (k) { out[k.kind] = { plugin: p.id, schema: k.schema, needs: k.needs || [] }; });
    });
    return out;
  }

  /** Every kind a known plugin (active or not) provides: kind -> { plugin, title, state }. */
  function knownKinds() {
    var out = {};
    plugins.forEach(function (p) {
      contrib(p, 'kinds').forEach(function (k) {
        out[k.kind] = { plugin: p.id, title: (p.manifest && p.manifest.title) || p.id, state: p.state };
      });
    });
    return out;
  }

  function entriesOf(point, filter) {
    var out = [];
    plugins.forEach(function (p) {
      if (!isActive(p)) return;
      contrib(p, point).forEach(function (e) {
        if (!filter || filter(e)) out.push({ plugin: p, entry: e, key: p.id + '/' + e.id });
      });
    });
    return out;
  }

  /** Drawer tabs of active plugins: [{ key, title, icon, mount(el, extraCtx) }]. */
  function drawerTabs() {
    return entriesOf('drawer.tabs').map(function (t) {
      return {
        key: t.key, title: t.entry.title, icon: t.entry.icon, plugin: t.plugin.id,
        mount: function (el, extra) {
          var sel = extra && extra.selection ? extra.selection() : null;
          var h = inFrame(t.plugin, el, t.entry.entry, 'mount', [], pluginCtx(t.plugin), t.entry.title + ' (' + t.plugin.manifest.title + ')', sel);
          // The frame reads the selection from pushes, not by calling back.
          var off = extra && extra.onSelection ? extra.onSelection(function (s) { h.setSelection(s); }) : null;
          return Promise.resolve(frameInstance(h, off));
        }
      };
    });
  }

  /** Dock sections for a component layer: [{ key, title, render(el, selection, extra) }]. */
  function dockSections(layer) {
    return entriesOf('dock.sections', function (e) { return !e.for || !e.for.length || e.for.indexOf(layer) >= 0; })
      .map(function (s) {
        return {
          key: s.key, title: s.entry.title, plugin: s.plugin.id,
          render: function (el, selection) {
            var h = inFrame(s.plugin, el, s.entry.entry, 'render', [selection], pluginCtx(s.plugin),
                            s.entry.title + ' (' + s.plugin.manifest.title + ')', selection);
            return Promise.resolve(frameInstance(h));
          }
        };
      });
  }

  /**
   * File views of active plugins that draw view type `type` (their `for`):
   * [{ key, title, icon, plugin, mount(el, data, onReveal) }]. A mounted
   * view gets `data` as its selection (ctx.selection / ctx.onSelection),
   * setData(d) pushes new data, and the view's ctx.reveal(target) calls
   * onReveal(target) -- e.g. { node } to show a node in the source text.
   * ctx.edit(change) calls onEdit(change), whose result (or rejection) is
   * the view's answer; without onEdit the view is read-only.
   * ctx.breakpoint(id) calls onBreakpoint(id): a step's breakpoint dot was
   * clicked (a view that draws breakpoints, flow-view).
   */
  function fileViews(type) {
    return entriesOf('file.views', function (e) { return (e.for || []).indexOf(type) >= 0; })
      .map(function (v) {
        return {
          key: v.key, title: v.entry.title, icon: v.entry.icon, plugin: v.plugin.id,
          pluginTitle: v.plugin.manifest.title,
          mount: function (el, data, onReveal, onEdit, onBreakpoint) {
            var h = inFrame(v.plugin, el, v.entry.entry, 'mount', [], pluginCtx(v.plugin),
                            v.entry.title + ' (' + v.plugin.manifest.title + ')', data, onReveal, onEdit, onBreakpoint);
            var inst = frameInstance(h);
            inst.setData = function (d) { h.setSelection(d); };
            inst.ready = h.ready;
            return inst;
          }
        };
      });
  }

  /** Plugins (active or not) that contribute a file view of `type`: [{ id, title, state }]. */
  function fileViewProviders(type) {
    return plugins.filter(function (p) {
      return contrib(p, 'file.views').some(function (e) { return (e.for || []).indexOf(type) >= 0; });
    }).map(function (p) { return { id: p.id, title: (p.manifest && p.manifest.title) || p.id, state: p.state }; });
  }

  function list() {
    return plugins.map(function (p) {
      return { id: p.id, title: (p.manifest && p.manifest.title) || p.id, version: p.manifest && p.manifest.version,
               source: p.source, service: p.service || '', isolation: p.manifest && p.manifest.isolation, state: p.state,
               error: p.error || '', issues: (p.issues || []).map(function (i) { return i.rule + ' ' + i.path + ': ' + i.message; }) };
    });
  }

  function state(id) { var p = byId(id); return p ? p.state : 'missing'; }

  // ------------------------------------------------------------ enable / disable

  function setEnabled(id, on) {
    var p = byId(id);
    if (!p || p.state === 'refused' || p.state === 'unavailable' || p.state === 'blocked' || p.state === 'offline' || !p.manifest) {
      return Promise.resolve(false);
    }
    var off = disabledSet();
    var en = enabledSet();
    if (on) { off.delete(id); en.add(id); } else { off.add(id); en.delete(id); }
    saveDisabled(off);
    saveEnabled(en);
    if (!on) {
      removeAll(p);
      p.state = 'disabled';
      notify({ plugin: id, enabled: false });
      return Promise.resolve(true);
    }
    if (p.state === 'active') return Promise.resolve(true);
    return apply(p).then(function () {
      notify({ plugin: id, enabled: p.state === 'active' });
      return p.state === 'active';
    });
  }

  // ------------------------------------------------------------ manager (Administrator → Plugins)

  var STATE_TEXT = { active: 'active', disabled: 'off', refused: 'refused', error: 'failed to load',
                     unavailable: 'desktop app only', loading: 'loading', pending: 'pending', blocked: 'not allowed',
                     offline: 'service offline', restart: 'restart to load' };

  function contributionsText(p) {
    var c = (p.manifest && p.manifest.contributes) || {};
    return Object.keys(c).map(function (k) {
      var arr = c[k] || [];
      var names = arr.map(function (e) { return e.kind || e.group || e.title || e.id; });
      return k + ': ' + names.join(', ');
    }).join(' · ');
  }

  var managerModal = null;
  function openManager() {
    // Turning plugins on or off is an administrator's job (settings "view").
    if (MM.viewHas && !MM.viewHas('admin')) return;
    var el = document.getElementById('pluginsModal');
    if (!el) {
      el = document.createElement('div');
      el.className = 'modal fade';
      el.id = 'pluginsModal';
      el.tabIndex = -1;
      el.setAttribute('aria-labelledby', 'pluginsModalTitle');
      el.setAttribute('aria-hidden', 'true');
      el.innerHTML = '<div class="modal-dialog modal-lg modal-dialog-scrollable"><div class="modal-content">' +
        '<div class="modal-header"><h5 class="modal-title" id="pluginsModalTitle">Plugins</h5>' +
        '<button type="button" class="btn-close" data-bs-dismiss="modal" aria-label="Close"></button></div>' +
        '<div class="modal-body"><p class="endo-note mb-2">Plugins add tile kinds, tabs, views and commands to this GUI. ' +
        'Turning one off takes effect at once, on this PC only. Installed plugins live in ' +
        '<code>%APPDATA%\\DevAtServGUI\\plugins\\&lt;id&gt;\\</code>.</p>' +
        (canInstall() ? '<div class="mb-2"><button type="button" class="btn btn-sm btn-outline-primary" id="pluginInstallBtn">' +
          'Install from folder…</button></div>' +
          '<div id="pluginInstallBox"></div>' : '') +
        '<div id="pluginsList"></div></div></div></div>';
      document.body.appendChild(el);
      var ib = el.querySelector('#pluginInstallBtn');
      if (ib) ib.addEventListener('click', function () { pickToInstall(); });
    }
    managerModal = bootstrap.Modal.getOrCreateInstance(el);
    renderManager();
    managerModal.show();
  }

  /** The other Consul services a service plugin calls (binds.uses of its loaded plugin.json). */
  function usesOf(p) {
    var b = (p.manifest && p.manifest.binds) || {};
    return Array.isArray(b.uses) ? b.uses : [];
  }

  function renderManager() {
    var box = document.getElementById('pluginsList');
    if (!box) return;
    box.innerHTML = plugins.map(function (p) {
      var m = p.manifest || {};
      var canToggle = p.state !== 'refused' && p.state !== 'unavailable' && p.state !== 'blocked' &&
                      p.state !== 'offline' && p.state !== 'restart' && !!p.manifest;
      var isService = p.source === 'service' && !p.conflict;
      var isWindow = !isService && m.isolation === 'window' && p.state !== 'refused' && p.state !== 'unavailable';
      var allowed = isService ? allowedSet().has(serviceKey(p)) : (isWindow && windowRecords[p.id] && windowRecords[p.id].allowed);
      var source = p.source === 'service' ? 'service ' + p.service : p.source;
      var on = p.state === 'active' || p.state === 'loading' || p.state === 'pending' || p.state === 'error';
      var errs = (p.issues || []).filter(function (i) { return i.severity === 'error'; });
      return '<div class="plugin-row state-' + p.state + '" data-plugin="' + esc(p.id) + '">' +
        '<div class="form-check form-switch m-0"><input class="form-check-input" type="checkbox" role="switch"' +
        ' id="pluginToggle-' + esc(p.id) + '"' + (on ? ' checked' : '') + (canToggle ? '' : ' disabled') +
        ' aria-label="' + esc((m.title || p.id) + ' enabled') + '"></div>' +
        '<div class="plugin-main"><div class="plugin-title"><strong>' + esc(m.title || p.id) + '</strong> ' +
        '<code>' + esc(p.id) + '</code> <span class="endo-muted">' + esc(m.version || '') + ' · ' + esc(source) +
        ' · ' + esc(m.isolation || '?') + '</span>' +
        '<span class="plugin-state">' + esc(STATE_TEXT[p.state] || p.state) + '</span></div>' +
        (m.description ? '<div class="plugin-desc">' + esc(m.description) + '</div>' : '') +
        '<div class="plugin-contrib">' + esc(contributionsText(p)) + '</div>' +
        (isWindow ? '<div class="form-check form-switch plugin-allow mt-1"><input class="form-check-input" type="checkbox" role="switch"' +
          ' id="pluginAllow-' + esc(p.id) + '"' + (allowed ? ' checked' : '') + '>' +
          '<label class="form-check-label" for="pluginAllow-' + esc(p.id) + '">Allowed to open its own window and start processes' +
          ' <span class="endo-muted">(window-plugin allow-list)</span></label></div>' : '') +
        (isService ? '<div class="form-check form-switch plugin-allow mt-1"><input class="form-check-input" type="checkbox" role="switch"' +
          ' id="pluginAllow-' + esc(p.id) + '"' + (allowed ? ' checked' : '') + '>' +
          '<label class="form-check-label" for="pluginAllow-' + esc(p.id) + '">Allowed on this PC: download it from <strong>' +
          esc(p.service) + '</strong> and run it <span class="endo-muted">(sandboxed frames; it can call that service' +
          ' and only the services its plugin.json names under binds.uses)</span>' +
          '</label></div>' : '') +
        (isService && usesOf(p).length ? '<div class="plugin-uses endo-muted mt-1">Also calls: ' +
          usesOf(p).map(function (u) { return '<code>' + esc(u) + '</code>'; }).join(', ') + '</div>' : '') +
        (p.error ? '<div class="endo-error mt-1">' + esc(p.error) + '</div>' : '') +
        (errs.length ? '<div class="endo-refused mt-1">' + MM.endo.issuesListHtml(errs) + '</div>' : '') +
        ((p.source === 'installed' && canUninstall()) || (isService && allowed) ? '<div class="plugin-remove mt-1">' +
          '<button type="button" class="btn btn-sm btn-outline-danger" id="pluginRemove-' + esc(p.id) + '">Remove</button></div>' : '') +
        '</div></div>';
    }).join('') || '<p class="endo-muted">No plugins found.</p>';
    box.querySelectorAll('.plugin-remove .btn').forEach(function (b) {
      b.addEventListener('click', function () {
        var row = b.closest('.plugin-remove');
        var id = b.closest('.plugin-row').getAttribute('data-plugin');
        var p = byId(id);
        var bundled = p && p.replacesBundled;
        var fromService = p && p.source === 'service';
        var what = fromService
          ? '; it stops running here, and opening ' + esc(p.service) + ' offers it again'
          : (bundled ? '; the version that ships with the GUI comes back' : '');
        row.innerHTML = '<span class="small me-2">Remove ' + esc((p && p.manifest && p.manifest.title) || id) +
          ' from this PC' + what + '?</span>' +
          '<button type="button" class="btn btn-sm btn-danger me-1" id="pluginRemoveYes-' + esc(id) + '">Remove</button>' +
          '<button type="button" class="btn btn-sm btn-outline-secondary" id="pluginRemoveNo-' + esc(id) + '">Cancel</button>';
        row.querySelector('.btn-outline-secondary').addEventListener('click', renderManager);
        row.querySelector('.btn-danger').addEventListener('click', function () {
          row.querySelectorAll('button').forEach(function (x) { x.disabled = true; });
          (fromService ? removeServicePlugin(id) : uninstall(id)).then(renderManager, renderManager);
        });
      });
    });
    box.querySelectorAll('.form-check-input').forEach(function (inp) {
      inp.addEventListener('change', function () {
        var id = inp.closest('.plugin-row').getAttribute('data-plugin');
        inp.disabled = true;
        var change = /^pluginAllow-/.test(inp.id) ? setAllowed(id, inp.checked) : setEnabled(id, inp.checked);
        change.then(renderManager, renderManager);
      });
    });
  }

  // ------------------------------------------------------------ install from a folder

  function canInstall() {
    var api = window.electronAPI;
    return !!(api && typeof api.pickPluginFolder === 'function' && typeof api.installPluginFolder === 'function');
  }

  function linesHtml(cls, title, lines) {
    if (!lines || !lines.length) return '';
    return '<div class="' + cls + ' mt-1"><b>' + esc(title) + '</b><ul class="mb-0">' +
      lines.map(function (l) { return '<li>' + esc(l) + '</li>'; }).join('') + '</ul></div>';
  }

  /** The check of a folder, with Install / Replace when it passed. */
  function renderInstallCheck(r) {
    var box = document.getElementById('pluginInstallBox');
    if (!box) return;
    var m = r.manifest || {};
    var verb = r.existing ? 'Replace' : 'Install';
    box.innerHTML = '<div class="plugin-install card card-body p-2 mb-2" data-ok="' + (r.ok ? '1' : '0') + '">' +
      '<div><strong>' + esc(m.title || r.id || 'Plugin') + '</strong> ' + (r.id ? '<code>' + esc(r.id) + '</code> ' : '') +
      '<span class="endo-muted">' + esc(m.version || '') + (m.isolation ? ' · ' + esc(m.isolation) : '') + '</span></div>' +
      '<div class="endo-muted small text-break">' + esc(r.folder || '') +
      (r.files !== undefined ? ' · ' + r.files + ' files' : '') + '</div>' +
      (r.ok && r.existing ? '<div class="small mt-1">Replaces the installed version ' + esc(r.existing.version || '?') + '.</div>' : '') +
      linesHtml('endo-refused', r.ok ? '' : 'Cannot install:', r.errors) +
      linesHtml('endo-muted small', 'Warnings:', r.warnings) +
      '<div class="mt-2 d-flex gap-2">' +
      (r.ok ? '<button type="button" class="btn btn-sm btn-primary" id="pluginInstallGo">' + verb + '</button>' : '') +
      '<button type="button" class="btn btn-sm btn-outline-secondary" id="pluginInstallCancel">' + (r.ok ? 'Cancel' : 'Close') + '</button>' +
      '</div></div>';
    box.querySelector('#pluginInstallCancel').addEventListener('click', function () { box.innerHTML = ''; });
    var go = box.querySelector('#pluginInstallGo');
    if (go) go.addEventListener('click', function () {
      go.disabled = true;
      installFolder(r.folder, { replace: !!r.existing });
    });
  }

  /** Pick a folder and check it; nothing is copied until the user confirms. */
  function pickToInstall() {
    if (!canInstall()) return Promise.resolve(null);
    return Promise.resolve(window.electronAPI.pickPluginFolder()).then(function (folder) {
      return folder ? checkFolder(folder) : null;
    });
  }

  function checkFolder(folder) {
    return Promise.resolve(window.electronAPI.checkPluginFolder(folder)).then(function (r) {
      renderInstallCheck(r);
      return r;
    });
  }

  /**
   * Validate and copy a folder into the installed plugins, then load it
   * without a restart (a window plugin needs one: its code runs in the main
   * process). An installed plugin of the same id is replaced only with
   * { replace: true }.
   */
  function installFolder(folder, opts) {
    if (!canInstall()) return Promise.resolve({ ok: false, errors: ['needs the desktop app'] });
    return ready.then(function () {
      return window.electronAPI.installPluginFolder(folder, opts || {});
    }).then(function (r) {
      if (!r || !r.ok) { renderInstallCheck(r || { errors: ['no answer'] }); return r; }
      return addInstalled(r).then(function (p) {
        var box = document.getElementById('pluginInstallBox');
        if (box) box.innerHTML = '';
        renderManager();
        var text = (r.replaced ? 'Replaced' : 'Installed') + ' version ' + (r.manifest.version || '?') + ': ' +
          (p.state === 'active' ? 'active now.' : STATE_TEXT[p.state] || p.state) + (p.error ? ' (' + p.error + ')' : '');
        if (MM.showToast) MM.showToast(r.manifest.title || r.id, text, p.state === 'active' || p.state === 'restart' ? 'success' : 'warning');
        return r;
      });
    });
  }

  function canUninstall() {
    var api = window.electronAPI;
    return !!(api && typeof api.uninstallPlugin === 'function');
  }

  /** The bundled plugin of an id, read again from web/plugins (null when none ships). */
  function bundledPlugin(id) {
    var bundledBase = new URL('plugins/', document.baseURI).href;
    return fetchJson(bundledBase + 'index.json').then(function (idx) {
      if ((idx.plugins || []).indexOf(id) < 0) return null;
      var base = bundledBase + id + '/';
      return fetchJson(base + 'plugin.json').then(function (m) {
        return { id: id, manifest: m, base: base, source: 'bundled' };
      }, function (e) {
        return { id: id, manifest: null, base: base, source: 'bundled', error: e.message };
      });
    }).catch(function () { return null; });
  }

  /**
   * Remove an installed plugin: it is unloaded, its folder deleted, and a
   * bundled plugin of the same id takes its place again. Its settings stay,
   * so installing it again keeps them. A window plugin's main-process code
   * stops only with a restart of the GUI.
   */
  function uninstall(id) {
    var p = byId(id);
    if (!canUninstall() || !p || p.source !== 'installed') {
      return Promise.resolve({ ok: false, errors: ['"' + id + '" is not an installed plugin'] });
    }
    var title = (p.manifest && p.manifest.title) || id;
    return Promise.resolve(window.electronAPI.uninstallPlugin(id)).then(function (r) {
      if (!r || !r.ok) {
        if (MM.showToast) MM.showToast(title, 'Not removed: ' + ((r && r.errors || []).join('; ') || 'no answer'), 'danger');
        return r;
      }
      var at = plugins.indexOf(p);
      if (isActive(p)) removeAll(p);
      plugins.splice(at, 1);
      if (MM.endo.frames && MM.endo.frames.forget) MM.endo.frames.forget(p.base);
      var isWindow = p.manifest && p.manifest.isolation === 'window';
      return bundledPlugin(id).then(function (b) {
        if (!b) return null;
        assess([b], pluginSchema);
        plugins.splice(at, 0, b);
        return b.state === 'pending' ? apply(b).then(function () { return b; }) : b;
      }).then(function (b) {
        notify({ plugin: id, uninstalled: true });
        var text = 'Removed from this PC' + (b ? '; the version that ships with the GUI is ' + (STATE_TEXT[b.state] || b.state) : '') +
          (isWindow ? '. Restart the GUI to stop its main-process code.' : '.');
        if (MM.showToast) MM.showToast(title, text, 'success');
        return r;
      });
    });
  }

  /**
   * Remove a plugin a service delivers from this PC: the allowance is
   * withdrawn (it is unloaded and no longer downloaded or run) and a Not now
   * is forgotten, so opening the service offers it again. Its files stay:
   * they are the service's GUI folder, which its panel uses too.
   */
  function removeServicePlugin(id) {
    var p = byId(id);
    if (!p || p.source !== 'service') return Promise.resolve(false);
    var d = declinedSet();
    d.delete(serviceKey(p));
    saveDeclined(d);
    var title = (p.manifest && p.manifest.title) || id;
    return setServiceAllowed(p, false).then(function () {
      if (MM.showToast) MM.showToast(title, 'Removed from this PC. Opening ' + p.service + ' offers it again.', 'success');
      return true;
    });
  }

  /** Put a freshly installed plugin in the list (in place of one with its id) and load it. */
  function addInstalled(r) {
    var old = byId(r.id);
    var at = old ? plugins.indexOf(old) : plugins.length;
    if (old) {
      if (isActive(old)) removeAll(old);
      plugins.splice(at, 1);
    }
    if (MM.endo.frames && MM.endo.frames.forget) MM.endo.frames.forget(r.base);
    var p = { id: r.id, manifest: r.manifest, base: r.base, source: 'installed', replacesBundled: !!r.bundled };
    assess([p], pluginSchema);
    if (r.manifest.isolation === 'window' && p.state !== 'refused') {
      p.state = 'restart';
      p.error = 'its code runs in the main process: restart the GUI, then allow it here';
    }
    plugins.splice(at, 0, p);
    var load = p.state === 'pending' ? apply(p) : Promise.resolve();
    return load.then(function () {
      notify({ plugin: p.id, installed: true });
      return p;
    });
  }

  // ------------------------------------------------------------ ask when a service is opened

  function declinedSet() {
    try { return new Set(JSON.parse(localStorage.getItem(SERVICE_DECLINED_KEY) || '[]')); } catch (e) { return new Set(); }
  }
  function saveDeclined(set) {
    try { localStorage.setItem(SERVICE_DECLINED_KEY, JSON.stringify(Array.from(set).sort())); } catch (e) { /* storage unavailable */ }
  }

  /** The plugin a service (in that Consul) delivers, or null. */
  function offerOf(service, consulUrl) {
    return plugins.filter(function (p) {
      return p.source === 'service' && !p.conflict && p.service === service && consulOf(p.consulUrl) === consulOf(consulUrl);
    })[0] || null;
  }

  /**
   * What a service offers, for its row in the Services view: null, or
   * { id, title, state, mode (its first navigator's view, when active),
   *   declined (Not now was chosen), canAllow (the user is an administrator) }.
   */
  function serviceOffer(service, consulUrl) {
    var p = offerOf(service, consulUrl);
    if (!p) return null;
    var nav = isActive(p) ? contrib(p, 'navigators')[0] : null;
    return { id: p.id, title: (p.manifest && p.manifest.title) || p.id, state: p.state,
             mode: nav ? modeFor(p, nav) : '', declined: declinedSet().has(serviceKey(p)),
             canAllow: !MM.viewHas || MM.viewHas('admin') };
  }

  /** The service's plugin.json, fetched and checked; no code is run. */
  function previewService(p) {
    var files = p.local ? Promise.resolve() : Promise.resolve().then(function () {
      return hooks.fetchServiceFiles({ service: p.service, consulUrl: p.consulUrl, folder: p.folder });
    }).catch(function () { /* the copy on disk may still do */ });
    return files.then(function () { return fetchJson(p.base + 'plugin.json'); }).then(function (m) {
      var issues = C().lintPlugin(m, { schema: pluginSchema, source: 'service' });
      if (m && m.plugin !== p.id) issues.push({ rule: 'S', severity: 'error', path: 'plugin', message: 'does not match Meta.gui_plugin' });
      return { manifest: m, issues: issues };
    });
  }

  /** The popup: resolves true for Install, false for Not now (or closed). */
  function showAllowModal(p, m) {
    return new Promise(function (resolve) {
      var old = document.getElementById('servicePluginModal');
      if (old) { var inst = bootstrap.Modal.getInstance(old); if (inst) inst.dispose(); old.remove(); }
      var uses = ((m.binds || {}).uses || []);
      var caps = ((m.requires || {}).capabilities || []);
      var POINT_TEXT = { navigators: 'a view in the nav rail', 'stage.views': 'a page', 'drawer.tabs': 'a Bench drawer tab',
                         'dock.sections': 'a Bench dock section', 'file.views': 'a file view', commands: 'a command',
                         'ribbon.groups': 'ribbon buttons', kinds: 'a tile kind', settings: 'settings' };
      var c = m.contributes || {};
      var adds = Object.keys(c).filter(function (k) { return Array.isArray(c[k]) && c[k].length; }).map(function (k) {
        var names = c[k].map(function (e) { return e.title || e.kind || e.id || e.key || e.group; }).filter(Boolean);
        return (POINT_TEXT[k] || k) + (names.length ? ' (' + names.join(', ') + ')' : '');
      }).join('; ');
      var el = document.createElement('div');
      el.className = 'modal fade';
      el.id = 'servicePluginModal';
      el.tabIndex = -1;
      el.setAttribute('aria-labelledby', 'servicePluginModalTitle');
      el.setAttribute('aria-hidden', 'true');
      el.innerHTML = '<div class="modal-dialog"><div class="modal-content">' +
        '<div class="modal-header"><h5 class="modal-title" id="servicePluginModalTitle">Install ' + esc(m.title || p.id) + '?</h5>' +
        '<button type="button" class="btn-close" data-bs-dismiss="modal" aria-label="Close"></button></div>' +
        '<div class="modal-body">' +
        '<p>The service <strong>' + esc(p.service) + '</strong> comes with a plugin for this GUI.</p>' +
        '<dl class="row small mb-2">' +
        '<dt class="col-4">Plugin</dt><dd class="col-8"><code>' + esc(p.id) + '</code> ' + esc(m.version || '') + '</dd>' +
        (m.description ? '<dt class="col-4">What it is</dt><dd class="col-8">' + esc(m.description) + '</dd>' : '') +
        (adds ? '<dt class="col-4">Adds</dt><dd class="col-8">' + esc(adds) + '</dd>' : '') +
        (caps.length ? '<dt class="col-4">May</dt><dd class="col-8">' + caps.map(function (c) { return '<code>' + esc(c) + '</code>'; }).join(', ') + '</dd>' : '') +
        (uses.length ? '<dt class="col-4">Also calls</dt><dd class="col-8">' + uses.map(function (u) { return '<code>' + esc(u) + '</code>'; }).join(', ') + '</dd>' : '') +
        '</dl>' +
        '<p class="endo-muted small mb-0">Install downloads it from the service and runs it in sandboxed frames, on this PC. ' +
        'Change this later under Administrator &rarr; Plugins.</p></div>' +
        '<div class="modal-footer">' +
        '<button type="button" class="btn btn-outline-secondary" id="servicePluginNo" data-bs-dismiss="modal">Not now</button>' +
        '<button type="button" class="btn btn-primary" id="servicePluginYes">Install</button></div></div></div>';
      document.body.appendChild(el);
      var yes = false;
      var modal = bootstrap.Modal.getOrCreateInstance(el);
      el.querySelector('#servicePluginYes').addEventListener('click', function () { yes = true; modal.hide(); });
      el.addEventListener('hidden.bs.modal', function () {
        modal.dispose();
        el.remove();
        resolve(yes);
      });
      modal.show();
    });
  }

  /**
   * Ask an administrator whether to install the plugin a service delivers
   * (allow it on this PC). Resolves 'allowed', 'declined', 'failed',
   * 'refused' (its plugin.json does not pass) or 'none' (nothing to ask:
   * no plugin, already decided, not an administrator). Not now is
   * remembered; { force: true } asks again anyway.
   */
  function askToAllow(service, consulUrl, opts) {
    return ready.then(function () {
      var p = offerOf(service, consulUrl);
      if (!p || p.state !== 'blocked') return 'none';
      if (MM.viewHas && !MM.viewHas('admin')) return 'none';
      var key = serviceKey(p);
      if (!(opts && opts.force) && declinedSet().has(key)) return 'declined';
      return previewService(p).then(function (pv) {
        if (C().hasErrors(pv.issues)) {
          console.warn('[plugins] ' + p.id + ' from ' + p.service + ' does not pass its checks; not offered');
          return 'refused';
        }
        return showAllowModal(p, pv.manifest).then(function (yes) {
          var d = declinedSet();
          if (!yes) { d.add(key); saveDeclined(d); return 'declined'; }
          d.delete(key);
          saveDeclined(d);
          return setServiceAllowed(p, true).then(function (ok) { return ok ? 'allowed' : 'failed'; });
        });
      }, function (e) {
        console.warn('[plugins] ' + p.id + ': no readable plugin.json from ' + p.service + ':', e.message || e);
        return 'refused';
      });
    });
  }

  // ------------------------------------------------------------ init

  function init(h) {
    hooks = Object.assign(hooks, h || {});
    var btn = document.getElementById('btnAdminPlugins');
    if (btn) btn.addEventListener('click', openManager);
    var api = window.electronAPI;
    var winList = api && typeof api.windowPlugins === 'function'
      ? Promise.resolve(api.windowPlugins()).catch(function () { return []; }) : Promise.resolve([]);
    Promise.all([discover(), fetchJson(SCHEMA_URL).catch(function () { return null; }), winList])
      .then(function (r) {
        (r[2] || []).forEach(function (rec) { windowRecords[rec.id] = rec; });
        plugins = r[0];
        pluginSchema = r[1];
        assess(plugins, r[1]);
        // Apply in index order so ribbon contributions keep a stable order.
        return plugins.reduce(function (chain, p) {
          return chain.then(function () { return p.state === 'pending' ? apply(p) : null; });
        }, Promise.resolve());
      })
      .catch(function (e) { console.warn('[plugins] loading failed:', e); })
      .then(function () {
        readyResolve();
        notify({ ready: true });
      });
    return ready;
  }

  MM.endo.plugins = {
    init: init,
    ready: ready,
    run: run,
    list: list,
    state: state,
    setEnabled: setEnabled,
    setAllowed: setAllowed,
    settings: function (id) { var p = byId(id); return p && p.manifest ? settingsOf(p) : null; },
    setSetting: setSetting,
    hasSettings: function () { return withSettings().length > 0; },
    renderSettings: renderSettings,
    offerServicePlugins: offerServicePlugins,
    kindInfo: kindInfo,
    knownKinds: knownKinds,
    drawerTabs: drawerTabs,
    dockSections: dockSections,
    fileViews: fileViews,
    fileViewProviders: fileViewProviders,
    modeChanged: modeChanged,
    openManager: openManager,
    canInstall: canInstall,
    checkFolder: checkFolder,
    installFolder: installFolder,
    uninstall: uninstall,
    removeServicePlugin: removeServicePlugin,
    serviceOffer: serviceOffer,
    askToAllow: askToAllow,
    onChange: function (fn) {
      listeners.push(fn);
      return function () { listeners = listeners.filter(function (f) { return f !== fn; }); };
    }
  };
})();
