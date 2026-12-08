# service-caller (template plugin)

A minimal plugin to copy: a **Caller** view in the nav rail that calls one
method of a service and shows the answer. The service is not fixed in the
code: the user picks it under **Configuration → Plugins → Service caller**.

| File | What it is |
|---|---|
| `plugin.json` | the manifest: settings, the binding, the view |
| `nav.js` | the left pane: which service it calls |
| `view.js` | the page: method, JSON arguments, Call, the answer |

To try it, replace `hello.v1.Greeter` in `binds.grpc` with your service's
proto service, then either use **Administrator → Plugins → Install from
folder…** and pick this folder (it is checked first and loaded at once), or
copy it to `%APPDATA%\DevAtServGUI\plugins\service-caller\` (or
`web/plugins/` and add the id to `web/plugins/index.json`) and restart the
GUI. The guide is `docs/md/plugin_guide.md`.
