# Writing a plugin

A plugin adds something to the Manager GUI itself: a view in the nav rail,
a page, a drawer tab, a dock section, a tile kind, a ribbon button. A
**component** shows one service on the Bench; a **plugin** is for anything
that is not one service's panel: a session manager, a caller, a viewer for
a file type.

This guide takes you from a copy of the template to a plugin that calls a
service the user picks. The rules in full are in the
[user guide](index.md#plugins); the manifest format is
`web/js/endo/contract/plugin.schema.json`.

## 1. Start from the template

`examples/plugins/service-caller/` is a complete plugin. It adds a
**Caller** view that calls a method of a service, and lets the user pick
that service under **Configuration → Plugins**.

```
service-caller/
  plugin.json   the manifest: what it adds, what it may do, its settings
  nav.js        the left pane of its view
  view.js       the page of its view
  README.md
```

1. Copy the folder and rename it to your plugin id (lowercase letters,
   digits and `-`, e.g. `bench-notes`). Set `"plugin"` in `plugin.json`
   to the same id.
2. Put it where the GUI finds it:

   | Where | Folder | Notes |
   |---|---|---|
   | Installed on this PC | `%APPDATA%\DevAtServGUI\plugins\<id>\` | wins over a bundled plugin of the same id |
   | Bundled with the GUI | `web/plugins/<id>/`, plus the id in `web/plugins/index.json` | ships with every install |
   | Delivered by a service | the service's GUI folder, named in Consul `Meta.gui_plugin` | see [Plugins a service delivers](index.md#plugins-a-service-delivers) |

3. Lint it: `node tools/endo-lint.js <folder>`. Fix every error; read the
   warnings.
4. Restart the GUI (or Ctrl+R). **Administrator → Plugins** lists it, with
   the reason if it was refused.

**Or install it from the GUI.** *Administrator → Plugins → Install from
folder…* runs the same checks on the folder you pick, plus: every `entry`
and every module it imports (`import … from './x.js'`) is in the folder, no
links, at most 2000 files and 50 MB. It lists what is wrong before anything
is copied; **Install** copies the folder to the installed plugins and loads
it without a restart. Picking it again after a change offers **Replace**.
Window plugins still need a restart. **Remove** on its row uninstalls it.

## 2. The manifest

```json
{
  "$schema": "../../../web/js/endo/contract/plugin.schema.json",
  "plugin": "service-caller",
  "version": "0.1.0",
  "title": "Service caller",
  "description": "One line: what it adds.",
  "requires": { "shell": "^2.5", "capabilities": ["grpc.call"] },
  "isolation": "frame",
  "binds": { "service": "target", "grpc": ["hello.v1.Greeter"] },
  "contributes": {
    "settings":     [ { "key": "target", "title": "Service", "type": "service" } ],
    "navigators":   [ { "id": "caller", "title": "Caller", "icon": "send", "entry": "nav.js", "role": "dev" } ],
    "stage.views":  [ { "id": "caller", "title": "Service caller", "entry": "view.js" } ]
  }
}
```

| Field | Meaning |
|---|---|
| `requires.shell` | the shell API it needs: `^2.3` basic, `^2.4` for `http.call`, `^2.5` for `settings` and `binds.service`. An older GUI refuses the manifest instead of failing later. |
| `requires.capabilities` | what its `ctx` may do (table in section 5). Ask only for what you use. |
| `isolation` | `frame` (code in sandboxed frames; use this), `schema` (no code), `window` (its own window and processes; bundled plugins only) |
| `binds` | which service `ctx.call` / `ctx.http` reach (section 4) |
| `contributes` | what it adds (below) |

**Contribution points.** Each entry names a module in the folder
(`entry`); bundled plugins may also name a view or action the shell already
has (`shell`).

| Point | Adds | The module exports |
|---|---|---|
| `navigators` | a view in the nav rail; its module draws the left pane. `role`: `user`, `dev` (default) or `admin` sees it | `mount(el, ctx)` |
| `stage.views` | the page of the view with the same `id` | `mount(el, ctx)` |
| `drawer.tabs` | a tab in the Bench drawer | `mount(el, ctx)` |
| `dock.sections` | a section in the Bench dock | `render(el, selection, ctx)` |
| `file.views` | a view of a file type in the project view (`for`: the view types) | `mount(el, ctx)` |
| `commands` | a command (Ctrl+K, ribbon) | `run(ctx)` |
| `ribbon.groups` | buttons for its commands on a ribbon tab | (none: names commands) |
| `kinds` | a Bench tile kind, with a JSON `schema` for its tile | `render(el, tile, ctx)` |
| `settings` | its settings under Configuration → Plugins (section 4) | (none) |

`mount` may return `{ suspend(), resume(), destroy() }`; the GUI calls
them when the view is hidden, shown again or removed. Stop timers in
`suspend`; a hidden frame cannot call anything until it is resumed.

## 3. A view, step by step

The navigator draws the left pane, the stage view draws the page. They run
in two frames and share one **selection**: what one passes to
`ctx.reveal(target)` the other reads with `ctx.selection()` and
`ctx.onSelection(fn)`.

```js
// nav.js: a list; a click selects an item
export function mount(el, ctx) {
  el.innerHTML = '<ul class="list"></ul>';
  // ... fill the list ...
  el.querySelector('.list').addEventListener('click', (e) => {
    const id = e.target.dataset.id;
    if (id) ctx.reveal({ item: id });        // plain data only
  });
  return { destroy() { el.innerHTML = ''; } };
}

// view.js: shows the selected item
export function mount(el, ctx) {
  const draw = (sel) => { el.textContent = sel ? 'Item ' + sel.item : 'Pick an item'; };
  draw(ctx.selection());
  const off = ctx.onSelection(draw);
  return { destroy() { off(); } };
}
```

**Look.** Frames receive the GUI's theme as CSS variables, so a plugin
that uses them follows light and dark:
`--text`, `--muted`, `--surface`, `--surface-2`, `--rule`, `--accent`,
`--accent-soft`, `--good`, `--warn`, `--bad`, `--font-sans`, `--font-mono`;
in the left pane `--sidebar-bg`, `--sidebar-text`, `--sidebar-muted`.
Always give a fallback: `color: var(--muted, #5A665F)`.
`web/plugins/sessions/` is a larger example of a navigator and a page.

## 4. Settings, and calling a service the user picks

A plugin declares its settings; the GUI shows them under
**Configuration → Plugins**, keeps them per user on this PC, and loads the
plugin again when one changes. The plugin reads them as `ctx.settings`.

```json
"settings": [
  { "key": "target", "title": "Service", "type": "service", "default": "",
    "description": "Pick one the GUI sees, or type its Consul name." },
  { "key": "timeoutSeconds", "title": "Timeout (seconds)", "type": "number", "default": 10 },
  { "key": "mode", "title": "Mode", "type": "choice", "choices": ["short", "full"], "default": "short" },
  { "key": "pretty", "title": "Indent the answer", "type": "boolean", "default": true }
]
```

| `type` | Field | Value |
|---|---|---|
| `string` | text | a string |
| `number` | number | a number |
| `boolean` | checkbox | `true` / `false` |
| `choice` | list of `choices` | one of them |
| `service` | text with the Consul services the GUI sees | a Consul service name, or `""` |

**Binding to the chosen service.** `"binds": { "service": "target" }` makes
the `service` setting `target` the service `ctx.call` and `ctx.http` reach;
`binds.grpc` lists its proto services (the first is the default, others are
called as `"<ProtoService>/<Method>"`). `ctx.service` is the chosen name.

```js
export function mount(el, ctx) {
  const s = ctx.settings;
  el.querySelector('.svc').textContent = ctx.service || 'no service chosen';
  el.querySelector('button').onclick = async () => {
    try {
      const answer = await ctx.call('SayHello', { name: 'bench' }, { timeout: s.timeoutSeconds * 1000 });
      show(answer);
    } catch (e) {
      // e.code: NotBound, a gRPC status name (INVALID_ARGUMENT, ...) or BridgeError
      show(e.code + ': ' + e.message);
    }
  };
}
```

Until the user picks a service, a call is refused with `NotBound` and the
message tells them where to pick one. The GUI never needs an address: the
bridge looks the service up in Consul.

A **plugin a service delivers** is bound to that service and cannot use
`binds.service`; it may name other services in `binds.uses`. Its other
settings work the same way.

## 5. The ctx

| Member | Capability | What it does |
|---|---|---|
| `ctx.call(method, args, { timeout, metadata })` | `grpc.call` | unary gRPC call to the bound service; rejects with `code`, `details`, `requestId` |
| `ctx.describe(method)` | `grpc.call` | the method's input fields |
| `ctx.http(verb, path, { query, body, headers, timeout })` | `http.call` | REST call through the bridge; `"/path"` or `"<consul>:/path"` for a service in `binds.uses` ([details](rest_and_grpc_calls.md)) |
| `ctx.signals.subscribe(names, cb)` / `ctx.signals.set(name, value)` | `signals.subscribe` / `signals.set` | live signals |
| `ctx.session.current()` / `ctx.session.label(labels)` | `session.read` / `session.label` | the running session |
| `ctx.config.get(scope, key)` / `ctx.config.put(scope, key, value)` | `config.read` / `config.write` | small values the plugin keeps itself |
| `ctx.settings` | none | its settings (section 4) |
| `ctx.service`, `ctx.uses` | none | the bound service, the other services it may call |
| `ctx.selection()`, `ctx.onSelection(fn)`, `ctx.reveal(target)` | none | the shared selection (section 3) |
| `ctx.notify(kind, text)` | none | a toast: `info`, `success`, `warning`, `danger` |
| `ctx.confirm(message)` | none | asks the user; resolves `true` once they confirm (it stays pending if they cancel) |
| `endo.on('theme' \| 'suspend' \| 'resume', fn)` | none | the theme changed, the view was hidden or shown |

`files.project` and `process.spawn` exist for the plugins shipped with the
GUI (test projects, Graph Studio); a plugin a service delivers may not ask
for them.

## 6. What a plugin cannot do

It runs in a sandboxed frame, its own process:

- **No network.** Frames have `connect-src 'none'`; services are reached
  only through `ctx.call` / `ctx.http`, which check the capability and the
  binding first.
- **No access to the GUI's page.** It draws only inside its own element;
  everything else goes through `ctx`.
- **Only its own modules.** `import` works between files of its folder;
  nothing is loaded from the internet.

## 7. What the user sees before it runs

Users decide from what the manifest says, so write it for them:

- **Install from a folder** checks the folder before anything is copied:
  the manifest lints without errors, every `entry` and every module it
  imports is in the folder, no links, at most 2000 files and 50 MB (a
  `node_modules` folder counts: ship only what the plugin loads). Installing
  the same id again offers **Replace**, showing the installed `version`
  and the new one.
- **A plugin a service delivers** is offered to an administrator in a
  popup when they open the service. It shows `title`, `version`,
  `description` ("What it is"), the `title` of each contribution ("Adds"),
  `requires.capabilities` ("May") and `binds.uses` ("Also calls"). The
  first `navigators` entry is the view opened after **Install**. A plugin
  that fails its checks is not offered at all, so lint it in the service's
  build.
- **A bundled plugin** can ship turned off: add its id to `"off"` in
  `web/plugins/index.json` (the Sessions demo does). An administrator turns
  it on under Administrator → Plugins.

## 8. Test it

- **Lint:** `node tools/endo-lint.js <folder>`.
- **Unit tests:** test the logic of your modules with Node, as
  `test/endo/test_endo_plugins.js` does for the bundled plugins (lint
  clean, every `entry` exists, the pure functions).
- **In the GUI:** `test/gui/test_gui_plugin_settings.js` installs the
  template into a throw-away profile, opens its view, sets its service in
  Configuration and reads the frame's text. Copy it for your plugin and run
  it with `node_modules/electron/dist/electron.exe test/gui/<file>.js`.
  `test_gui_plugin_install.js` shows installing from a folder, and
  `test_gui_service_plugin_ask.js` a plugin a service delivers.
- **By hand:** start the GUI with `--dev`, open your view, then
  Administrator → Plugins to turn it off and on again.

## 9. Checklist before you ship

- [ ] `plugin` id = folder name; `version` raised when it changes
- [ ] `requires.shell` is the oldest shell it works with (`^2.5` with settings)
- [ ] only the capabilities it uses
- [ ] lints without errors
- [ ] every view handles "no service chosen" and failed calls
- [ ] colours from theme variables, with fallbacks
- [ ] timers stop in `suspend` / `destroy`
- [ ] a `description` and a `title` on every contribution: users read them before installing
- [ ] the main view is the first `navigators` entry
- [ ] the folder holds only what it loads (no links, no stray `node_modules`)
- [ ] a README: what it adds, its settings, the services it calls
