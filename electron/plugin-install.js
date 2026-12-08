/**
 * @fileoverview Install a plugin from a folder into <userData>/plugins/<id>/.
 *
 * checkPluginFolder() validates without changing anything; installPluginFolder()
 * validates again and copies. A folder is refused when:
 *   - it has no plugin.json, or plugin.json is not a JSON object;
 *   - the manifest fails the contract (schema and rules, as tools/endo-lint.js);
 *   - an entry, a module it imports, or a window plugin's "main" is missing
 *     or lies outside the folder;
 *   - it holds a link (symlink or junction), more than MAX_FILES files or
 *     more than MAX_BYTES bytes;
 *   - it is the plugins folder itself or lies inside it;
 *   - a plugin with the same id is already installed and `replace` is not set.
 *
 * The copy goes to a hidden staging folder first and is renamed into place,
 * so a failed copy never leaves half a plugin. No Electron dependency: the
 * tests call it from Node.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');

const GUI_ROOT = path.join(__dirname, '..');
const CONTRACT_DIR = path.join(GUI_ROOT, 'web', 'js', 'endo', 'contract');
const contract = require(path.join(CONTRACT_DIR, 'lint.js'));
const sdk = require(path.join(GUI_ROOT, 'web', 'js', 'endo', 'frame-sdk.js'));

const PLUGIN_ID = /^[a-z0-9][a-z0-9-]*$/;
const MAX_FILES = 2000;
const MAX_BYTES = 50 * 1024 * 1024;
const SKIP = new Set(['.git', '.svn', '.hg', '.DS_Store', 'Thumbs.db']);
const POINTS = ['kinds', 'navigators', 'stage.views', 'dock.sections', 'drawer.tabs', 'file.views', 'commands', 'renderers'];

let schemaCache = null;
function pluginSchema() {
  if (!schemaCache) schemaCache = readJson(path.join(CONTRACT_DIR, 'plugin.schema.json'));
  return schemaCache;
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf-8').replace(/^﻿/, ''));
}

function isInside(child, parent) {
  const rel = path.relative(parent, child);
  return rel === '' || (!!rel && !rel.startsWith('..') && !path.isAbsolute(rel));
}

/** Every file of the folder (relative, '/'-separated), refusing links and oversize trees. */
function walk(root, problems) {
  const files = [];
  let bytes = 0;
  (function visit(dir, rel) {
    let names;
    try { names = fs.readdirSync(dir); } catch (e) { problems.push('cannot read ' + (rel || '.') + ': ' + e.message); return; }
    for (const name of names) {
      if (SKIP.has(name)) continue;
      const full = path.join(dir, name);
      const r = rel ? rel + '/' + name : name;
      let st;
      try { st = fs.lstatSync(full); } catch (e) { problems.push('cannot read ' + r + ': ' + e.message); continue; }
      if (st.isSymbolicLink()) { problems.push(r + ' is a link; a plugin folder holds only plain files'); continue; }
      if (st.isDirectory()) { visit(full, r); continue; }
      if (!st.isFile()) { problems.push(r + ' is not a plain file'); continue; }
      files.push(r);
      bytes += st.size;
      if (files.length > MAX_FILES) { problems.push('more than ' + MAX_FILES + ' files'); return; }
    }
  })(root, '');
  if (bytes > MAX_BYTES) problems.push('larger than ' + Math.round(MAX_BYTES / 1048576) + ' MB (' + Math.round(bytes / 1048576) + ' MB)');
  return { files, bytes };
}

/** Each entry and the modules it imports exist in the folder. */
function checkModules(folder, manifest, fileSet, problems) {
  const c = manifest.contributes || {};
  const entries = [];
  POINTS.forEach((point) => {
    (Array.isArray(c[point]) ? c[point] : []).forEach((e, i) => {
      if (e && typeof e.entry === 'string') entries.push({ where: 'contributes["' + point + '"][' + i + '].entry', entry: e.entry });
    });
  });
  const seen = new Set();
  entries.forEach(({ where, entry }) => {
    const start = sdk.normalize(entry);
    if (!start) { problems.push(where + ': "' + entry + '" leaves the plugin folder'); return; }
    (function visit(p, from) {
      if (seen.has(p)) return;
      seen.add(p);
      if (!fileSet.has(p)) {
        problems.push(from ? from + ' imports "' + p + '", which is not in the folder' : where + ': "' + p + '" is not in the folder');
        return;
      }
      if (!/\.m?js$/.test(p)) return;
      let src = '';
      try { src = fs.readFileSync(path.join(folder, p), 'utf-8'); } catch (e) { return; }
      sdk.importsOf(p, src).forEach((dep) => visit(dep, p));
      // A specifier that climbs out of the folder resolves to null in importsOf; catch it here.
      String(src).replace(/(\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)(['"])(\.{1,2}\/[^'"\s]+)\2/g, (m, pre, q, spec) => {
        const dir = p.indexOf('/') >= 0 ? p.slice(0, p.lastIndexOf('/') + 1) : '';
        if (!sdk.normalize(dir + spec)) problems.push(p + ' imports "' + spec + '", which leaves the plugin folder');
        return m;
      });
    })(start, '');
  });
  if (manifest.isolation === 'window' && typeof manifest.main === 'string') {
    const main = path.resolve(folder, manifest.main);
    if (!isInside(main, folder) || main === folder) problems.push('main: "' + manifest.main + '" is outside the plugin folder');
    else if (!fileSet.has(path.relative(folder, main).split(path.sep).join('/'))) problems.push('main: "' + manifest.main + '" is not in the folder');
  }
}

/**
 * Validate a plugin folder; changes nothing.
 * @param {string} folder
 * @param {{pluginsDir: string, bundledDir?: string, shell?: string}} opts
 * @returns {{ok: boolean, folder: string, id?: string, manifest?: object, errors: string[],
 *            warnings: string[], files?: number, bytes?: number,
 *            existing?: {version: string}|null, bundled?: boolean}}
 */
function checkPluginFolder(folder, opts) {
  opts = opts || {};
  const out = { ok: false, folder: folder ? path.resolve(String(folder)) : '', errors: [], warnings: [] };
  if (!folder) { out.errors.push('no folder given'); return out; }
  folder = out.folder;
  let st;
  try { st = fs.statSync(folder); } catch (e) { out.errors.push('folder not found: ' + folder); return out; }
  if (!st.isDirectory()) { out.errors.push('not a folder: ' + folder); return out; }
  const pluginsDir = opts.pluginsDir ? path.resolve(opts.pluginsDir) : '';
  if (pluginsDir && isInside(folder, pluginsDir)) {
    out.errors.push('the folder is already in the plugins folder (' + pluginsDir + '); pick the folder you want to copy from');
    return out;
  }

  let manifest;
  try {
    manifest = readJson(path.join(folder, 'plugin.json'));
  } catch (e) {
    out.errors.push(e.code === 'ENOENT' ? 'no plugin.json in the folder' : 'plugin.json is not valid JSON: ' + e.message);
    return out;
  }
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    out.errors.push('plugin.json must be a JSON object');
    return out;
  }
  out.manifest = manifest;
  out.id = typeof manifest.plugin === 'string' ? manifest.plugin : '';

  contract.lintPlugin(manifest, { schema: pluginSchema(), shell: opts.shell }).forEach((i) => {
    (i.severity === 'error' ? out.errors : out.warnings).push(i.rule + ' ' + i.path + ': ' + i.message);
  });
  if (!PLUGIN_ID.test(out.id)) {
    if (!out.errors.some((e) => / plugin:/.test(e))) out.errors.push('plugin: the id must be lowercase letters, digits and "-"');
    return out;
  }

  const tree = walk(folder, out.errors);
  out.files = tree.files.length;
  out.bytes = tree.bytes;
  checkModules(folder, manifest, new Set(tree.files), out.errors);

  if (pluginsDir) {
    const dest = path.join(pluginsDir, out.id);
    out.existing = null;
    if (fs.existsSync(dest)) {
      let version = '';
      try { version = String(readJson(path.join(dest, 'plugin.json')).version || ''); } catch (e) { /* unreadable */ }
      out.existing = { version };
    }
  }
  out.bundled = !!(opts.bundledDir && fs.existsSync(path.join(opts.bundledDir, out.id, 'plugin.json')));
  if (out.bundled) out.warnings.push('a plugin "' + out.id + '" ships with the GUI; the installed one takes its place');
  if (manifest.isolation === 'window') {
    out.warnings.push('a window plugin runs code in the main process: it starts after a restart of the GUI, once allowed under Administrator -> Plugins');
  }
  out.ok = out.errors.length === 0;
  return out;
}

function removeTree(p) {
  try { fs.rmSync(p, { recursive: true, force: true, maxRetries: 3 }); } catch (e) { /* best effort */ }
}

/**
 * Validate, then copy the folder to <pluginsDir>/<id>/.
 * @param {string} folder
 * @param {{pluginsDir: string, bundledDir?: string, shell?: string, replace?: boolean}} opts
 * @returns {object} the check, plus `installed: true`, `replaced`, `dest` and `base` (its file:// URL) on success
 */
function installPluginFolder(folder, opts) {
  opts = opts || {};
  if (!opts.pluginsDir) throw new Error('installPluginFolder: pluginsDir is required');
  const check = checkPluginFolder(folder, opts);
  if (!check.ok) return check;
  if (check.existing && !opts.replace) {
    return Object.assign(check, { ok: false, conflict: true,
      errors: ['"' + check.id + '" is already installed' + (check.existing.version ? ' (version ' + check.existing.version + ')' : '') + '; replace it to continue'] });
  }
  const pluginsDir = path.resolve(opts.pluginsDir);
  const dest = path.join(pluginsDir, check.id);
  const stamp = process.pid + '-' + Date.now();
  const staging = path.join(pluginsDir, '.install-' + check.id + '-' + stamp);
  const old = path.join(pluginsDir, '.old-' + check.id + '-' + stamp);
  try {
    fs.mkdirSync(pluginsDir, { recursive: true });
    fs.cpSync(check.folder, staging, {
      recursive: true,
      filter: (src) => !SKIP.has(path.basename(src)),
    });
    const replaced = fs.existsSync(dest);
    if (replaced) fs.renameSync(dest, old);
    try {
      fs.renameSync(staging, dest);
    } catch (e) {
      if (replaced) fs.renameSync(old, dest);   // put the old version back
      throw e;
    }
    if (replaced) removeTree(old);
    return Object.assign(check, { installed: true, replaced, dest, base: pathToFileURL(dest + path.sep).href });
  } catch (e) {
    removeTree(staging);
    return Object.assign(check, { ok: false, errors: ['copy failed: ' + e.message] });
  }
}

/**
 * Remove an installed plugin: <pluginsDir>/<id>/. The folder is renamed
 * first and then deleted, so a file that is in use leaves a hidden leftover
 * (cleared on the next removal) instead of half a plugin.
 * @param {string} id
 * @param {{pluginsDir: string, bundledDir?: string}} opts
 * @returns {{ok: boolean, id: string, errors: string[], version?: string, bundled?: boolean}}
 */
function removeInstalledPlugin(id, opts) {
  opts = opts || {};
  if (!opts.pluginsDir) throw new Error('removeInstalledPlugin: pluginsDir is required');
  const out = { ok: false, id: String(id || ''), errors: [] };
  if (!PLUGIN_ID.test(out.id)) { out.errors.push('not a plugin id: "' + out.id + '"'); return out; }
  const pluginsDir = path.resolve(opts.pluginsDir);
  const dest = path.join(pluginsDir, out.id);
  let st;
  try { st = fs.lstatSync(dest); } catch (e) { out.errors.push('"' + out.id + '" is not installed'); return out; }
  if (!st.isDirectory() || st.isSymbolicLink()) { out.errors.push(dest + ' is not a plugin folder'); return out; }
  try { out.version = String(readJson(path.join(dest, 'plugin.json')).version || ''); } catch (e) { /* unreadable */ }
  // Leftovers of earlier removals that could not be deleted then.
  try {
    fs.readdirSync(pluginsDir).filter((n) => n.startsWith('.old-')).forEach((n) => removeTree(path.join(pluginsDir, n)));
  } catch (e) { /* none */ }
  const old = path.join(pluginsDir, '.old-' + out.id + '-' + process.pid + '-' + Date.now());
  try {
    fs.renameSync(dest, old);
  } catch (e) {
    out.errors.push('cannot remove ' + dest + ': ' + e.message);
    return out;
  }
  removeTree(old);
  out.bundled = !!(opts.bundledDir && fs.existsSync(path.join(opts.bundledDir, out.id, 'plugin.json')));
  out.ok = true;
  return out;
}

module.exports = { checkPluginFolder, installPluginFolder, removeInstalledPlugin, MAX_FILES, MAX_BYTES };
