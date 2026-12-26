export function loginPage(error = "") {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="light dark">
<link rel="icon" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 64 64'%3E%3Crect width='64' height='64' rx='14' fill='%23101c36'/%3E%3Cpath d='M22 17c-2.2 0-4.2 1.8-4.2 4.3C17.8 35.8 29.2 47 43.7 47c2.5 0 4.3-2 4.3-4.2v-4.5c0-1-.7-1.9-1.7-2.1l-5.5-1.1c-.9-.2-1.8.2-2.3 1l-2.1 2.8c-4.3-2.2-7.8-5.7-10-10l2.8-2.1c.8-.6 1.1-1.6.9-2.5l-1.1-5.5c-.2-1-1.1-1.8-2.1-1.8H22z' fill='white'/%3E%3C/svg%3E">
<title>Sign in · Contact Center</title>
<style>
:root{color-scheme:light dark;--paper:light-dark(#fff,#121315);--ink:light-dark(#14171f,#f0f1f3);--muted:light-dark(#576071,#a0a6b2);--hairline:light-dark(#e1e4ea,#2a2d31);--field-edge:light-dark(#b9c0cc,#5c6472);--field-edge-hover:light-dark(#8b93a3,#737b8c);--accent:light-dark(#1f45b8,#8fa8ff);--accent-hover:light-dark(#18378f,#adc0ff);--on-accent:light-dark(#fff,#111214);--danger:light-dark(#c22f2b,#f2837e);--navy:light-dark(#101c36,#1c2e58);--navy-line:light-dark(#26365a,#3a4f80);--focus:light-dark(#2b52cf,#9ab2ff);--radius:4px;--font-ui:system-ui,-apple-system,"Segoe UI",sans-serif}
*{box-sizing:border-box}
html,body{min-height:100%}
body{margin:0;background:var(--paper);color:var(--ink);font:400 13px/1.45 var(--font-ui)}
.frame{display:grid;grid-template-columns:256px minmax(0,1fr);min-height:100dvh}
.rail{display:flex;flex-direction:column;padding:18px 20px 12px;background:var(--navy);color:#fff}
.rail strong{font-size:15px;font-weight:600;line-height:1.3}
.body{display:flex;flex-direction:column;min-width:0;padding:48px clamp(24px,6vw,72px) 48px}
.form{display:flex;flex-direction:column;gap:14px;width:100%;max-width:560px;margin-block:auto}
h1{margin:0;font-size:18px;font-weight:600;line-height:1.3}
p{margin:0;color:var(--muted)}
.rows label{display:grid;grid-template-columns:220px minmax(0,1fr);align-items:center;column-gap:16px;min-height:44px;padding:8px 0;border-top:1px solid var(--hairline);color:var(--ink);font-size:13px;font-weight:500}
.rows label span{grid-column:1;grid-row:1}
input{grid-column:2;grid-row:1;width:100%;min-height:32px;padding:5px 10px;border:1px solid var(--field-edge);border-radius:var(--radius);background:var(--paper);color:var(--ink);font:inherit;font-weight:400}
input:hover{border-color:var(--field-edge-hover)}
input:focus{border-color:var(--accent);outline:2px solid color-mix(in srgb,var(--accent) 30%,transparent);outline-offset:0}
.actions{display:flex;align-items:center;flex-wrap:wrap;gap:8px;padding:12px 0 0 calc(220px + 16px);border-top:1px solid var(--hairline)}
button{display:inline-flex;align-items:center;justify-content:center;min-height:32px;padding:5px 13px;border:1px solid var(--accent);border-radius:var(--radius);background:var(--accent);color:var(--on-accent);font:inherit;font-weight:500;line-height:1.2;cursor:pointer}
button:hover{background:var(--accent-hover);border-color:var(--accent-hover)}
:focus-visible{outline:2px solid var(--focus);outline-offset:2px}
.error{margin:0;padding-left:calc(220px + 16px);color:var(--danger);font-size:13px;font-weight:500}
@media(max-width:860px){.frame{grid-template-columns:minmax(0,1fr);grid-template-rows:auto 1fr}.rail{padding:12px 16px;border-bottom:1px solid var(--navy-line)}.body{padding:28px 16px 36px}}
@media(max-width:560px){.rows label{grid-template-columns:minmax(0,1fr);row-gap:6px;align-items:start}.rows label span,input{grid-column:1;grid-row:auto}.actions,.error{padding-left:0}button,input{min-height:44px}}
</style></head><body><div class="frame"><div class="rail"><strong>Contact Center</strong></div>
<div class="body"><div class="form">
<h1>Sign in</h1>
<p>Enter the password to open the contact center.</p>
<form class="rows" method="POST" action="/__login" autocomplete="off">
<label for="password"><span>Password</span><input id="password" name="password" type="password" autofocus required></label>
<div class="actions"><button type="submit">Sign in</button></div>
${error ? `<div class="error" role="alert">${error}</div>` : ""}
</form></div></div></div></body></html>`;
}
