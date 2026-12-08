// service-caller: the page. Calls "<Method>" (the first proto service in
// binds.grpc) or "<ProtoService>/<Method>" on the service the user chose,
// with JSON arguments, and shows the answer or the error.
export function mount(el, ctx) {
  const s = ctx.settings;
  el.innerHTML = `
    <style>
      .sc { font: 13px/1.45 var(--font-sans, system-ui); color: var(--text, #16201B); display: grid; gap: 0.75rem; max-width: 52rem; }
      .sc h1 { font-size: 18px; margin: 0; }
      .sc .muted { color: var(--muted, #5A665F); }
      .sc input, .sc textarea { font: 13px var(--font-mono, monospace); padding: 0.4rem 0.5rem; border: 1px solid var(--rule, #D3D9D1);
        border-radius: 6px; background: var(--surface, #fff); color: inherit; width: 100%; box-sizing: border-box; }
      .sc button { justify-self: start; padding: 0.35rem 0.9rem; border-radius: 6px; border: 1px solid var(--accent, #127A69);
        background: var(--accent, #127A69); color: #fff; font: 500 13px var(--font-sans, system-ui); cursor: pointer; }
      .sc pre { margin: 0; padding: 0.6rem; border-radius: 6px; background: var(--surface-2, #F6F8F6); overflow: auto; max-height: 24rem; white-space: pre-wrap; word-break: break-word; }
      .sc .err { color: var(--bad, #B3261E); }
    </style>
    <div class="sc">
      <div><h1>Service caller</h1><div class="muted">Calls <strong class="svc"></strong>. Change it under Configuration &rarr; Plugins.</div></div>
      <label>Method <input class="m" value="SayHello" spellcheck="false"></label>
      <label>Arguments (JSON) <textarea class="a" rows="4" spellcheck="false">{ "name": "bench" }</textarea></label>
      <button type="button">Call</button>
      <pre class="out muted">No call yet.</pre>
    </div>`;
  el.querySelector('.svc').textContent = ctx.service || 'no service (choose one first)';
  const out = el.querySelector('.out');
  el.querySelector('button').addEventListener('click', async () => {
    out.className = 'out muted';
    out.textContent = 'Calling...';
    try {
      const args = JSON.parse(el.querySelector('.a').value || '{}');
      const answer = await ctx.call(el.querySelector('.m').value.trim(), args,
                                    { timeout: (Number(s.timeoutSeconds) || 10) * 1000 });
      out.className = 'out';
      out.textContent = JSON.stringify(answer, null, s.pretty ? 2 : 0);
    } catch (e) {
      // e.code: NotBound (no service chosen), a gRPC status name or BridgeError.
      out.className = 'out err';
      out.textContent = (e.code ? e.code + ': ' : '') + e.message;
    }
  });
  return { destroy() { el.innerHTML = ''; } };
}
