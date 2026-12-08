// service-caller: the left pane. Shows what the plugin is bound to; the
// binding itself is a setting (Configuration -> Plugins -> Service caller).
export function mount(el, ctx) {
  const s = ctx.settings;
  el.innerHTML = `
    <div style="padding:0.75rem;font:13px/1.45 var(--font-sans, system-ui);color:var(--sidebar-muted, #9AA6A0)">
      <div style="text-transform:uppercase;letter-spacing:0.06em;font-size:11px">Calls</div>
      <div class="svc" style="font:600 13px var(--font-mono, monospace);color:var(--sidebar-text, #fff);margin:0.2rem 0 0.6rem"></div>
      <div>Timeout ${Number(s.timeoutSeconds) || 10} s</div>
    </div>`;
  el.querySelector('.svc').textContent = ctx.service || 'none chosen';
  return { destroy() { el.innerHTML = ''; } };
}
