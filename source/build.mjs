import { writeFileSync } from 'node:fs';
const P = {
plus:'<path d="M5 12h14"/><path d="M12 5v14"/>',
search:'<circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/>',
pen:'<path d="M12 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.4 2.6a1 1 0 0 1 3 3l-9 9a2 2 0 0 1-.85.5l-2.87.84a.5.5 0 0 1-.62-.62l.84-2.87a2 2 0 0 1 .5-.85z"/>',
grid:'<rect width="7" height="7" x="3" y="3" rx="2"/><rect width="7" height="7" x="14" y="3" rx="2"/><rect width="7" height="7" x="14" y="14" rx="2"/><rect width="7" height="7" x="3" y="14" rx="2"/>',
folder:'<path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/>',
down:'<path d="m6 9 6 6 6-6"/>', right:'<path d="m9 18 6-6-6-6"/>', left:'<path d="m15 18-6-6 6-6"/>',
sliders:'<path d="M21 4h-7"/><path d="M10 4H3"/><path d="M21 12h-9"/><path d="M8 12H3"/><path d="M21 20h-5"/><path d="M12 20H3"/><path d="M14 2v4"/><path d="M8 10v4"/><path d="M16 18v4"/>',
branch:'<line x1="6" x2="6" y1="3" y2="15"/><circle cx="18" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><path d="M18 9a9 9 0 0 1-9 9"/>',
pr:'<circle cx="18" cy="18" r="3"/><circle cx="6" cy="6" r="3"/><path d="M13 6h3a2 2 0 0 1 2 2v7"/><line x1="6" x2="6" y1="9" y2="21"/>',
merge:'<circle cx="18" cy="18" r="3"/><circle cx="6" cy="6" r="3"/><path d="M6 21V9a9 9 0 0 0 9 9"/>',
clip:'<path d="m21.44 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l8.57-8.57A4 4 0 1 1 18 8.84l-8.59 8.57a2 2 0 0 1-2.83-2.83l8.49-8.48"/>',
mic:'<path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z"/><path d="M19 10v2a7 7 0 0 1-14 0v-2"/><line x1="12" x2="12" y1="19" y2="22"/>',
up:'<path d="m5 12 7-7 7 7"/><path d="M12 19V5"/>', arrowdown:'<path d="M12 5v14"/><path d="m19 12-7 7-7-7"/>',
check:'<circle cx="12" cy="12" r="9"/><path d="m8.5 12 2.5 2.5 4.5-4.5"/>', circle:'<circle cx="12" cy="12" r="9"/>',
term:'<polyline points="4 17 10 11 4 5"/><line x1="12" x2="20" y1="19" y2="19"/>',
file:'<path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z"/><path d="M14 2v4a2 2 0 0 0 2 2h4"/>',
review:'<rect width="8" height="4" x="8" y="2" rx="1"/><path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2"/><path d="m9 14 2 2 4-4"/>',
puzzle:'<path d="M15.4 4.4a1 1 0 0 0 1.7-.5 2.5 2.5 0 1 1 3 3 1 1 0 0 0-.5 1.7l1.7 1.7a2.4 2.4 0 0 1 0 3.4l-1.7 1.7a1 1 0 0 1-1.7-.5 2.5 2.5 0 1 0-3 3 1 1 0 0 1 .5 1.7l-1.7 1.7a2.4 2.4 0 0 1-3.4 0l-1.7-1.7a1 1 0 0 0-1.7.5 2.5 2.5 0 1 1-3-3 1 1 0 0 0 .5-1.7l-1.7-1.7a2.4 2.4 0 0 1 0-3.4l1.7-1.7a1 1 0 0 1 1.7.5 2.5 2.5 0 1 0 3-3 1 1 0 0 1-.5-1.7l1.7-1.7a2.4 2.4 0 0 1 3.4 0z"/>',
spark:'<path d="M9.9 15.5A2 2 0 0 0 8.5 14l-6.1-1.6a.5.5 0 0 1 0-1L8.5 10A2 2 0 0 0 9.9 8.5l1.6-6.1a.5.5 0 0 1 1 0L14 8.5a2 2 0 0 0 1.5 1.4l6.1 1.6a.5.5 0 0 1 0 1l-6.1 1.6a2 2 0 0 0-1.5 1.4l-1.6 6.1a.5.5 0 0 1-1 0z"/>',
x:'<path d="M18 6 6 18"/><path d="m6 6 12 12"/>', panel:'<rect width="18" height="18" x="3" y="3" rx="4"/><path d="M9 3v18"/>',
panelr:'<rect width="18" height="18" x="3" y="3" rx="4"/><path d="M15 3v18"/>',
shield:'<path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-.84c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z"/>',
wrench:'<path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z"/>',
bot:'<path d="M12 8V4H8"/><rect width="16" height="12" x="4" y="8" rx="3"/><path d="M2 14h2"/><path d="M20 14h2"/><path d="M15 13v2"/><path d="M9 13v2"/>',
globe:'<circle cx="12" cy="12" r="9"/><path d="M12 3a13 13 0 0 0 0 18 13 13 0 0 0 0-18"/><path d="M3 12h18"/>',
bell:'<path d="M10.3 21a2 2 0 0 0 3.4 0"/><path d="M3.3 15.3A1 1 0 0 0 4 17h16a1 1 0 0 0 .7-1.7C19.4 14 18 12.5 18 8A6 6 0 0 0 6 8c0 4.5-1.4 6-2.7 7.3"/>',
user:'<path d="M19 21v-2a4 4 0 0 0-4-4H9a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/>',
monitor:'<rect width="20" height="14" x="2" y="3" rx="3"/><line x1="8" x2="16" y1="21" y2="21"/><line x1="12" x2="12" y1="17" y2="21"/>',
key:'<path d="m15.5 7.5 2.3 2.3a1 1 0 0 0 1.4 0l2.1-2.1a1 1 0 0 0 0-1.4L19 4"/><path d="m21 2-9.6 9.6"/><circle cx="7.5" cy="15.5" r="5.5"/>',
archive:'<rect width="20" height="5" x="2" y="3" rx="1.5"/><path d="M4 8v11a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8"/><path d="M10 12h4"/>',
import:'<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" x2="12" y1="15" y2="3"/>',
more:'<circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/><circle cx="5" cy="12" r="1"/>',
alert:'<path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3"/><path d="M12 9v4"/><path d="M12 17h.01"/>',
copy:'<rect width="14" height="14" x="8" y="8" rx="3"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/>',
chart:'<line x1="12" x2="12" y1="20" y2="10"/><line x1="18" x2="18" y1="20" y2="4"/><line x1="6" x2="6" y1="20" y2="16"/>',
bag:'<path d="M6 2 3 6v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V6l-3-4Z"/><path d="M3 6h18"/><path d="M16 10a4 4 0 0 1-8 0"/>',
notes:'<path d="M2 6h4"/><path d="M2 10h4"/><path d="M2 14h4"/><path d="M2 18h4"/><rect width="16" height="20" x="4" y="2" rx="3"/>',
flow:'<rect width="8" height="8" x="3" y="3" rx="2"/><path d="M7 11v4a2 2 0 0 0 2 2h4"/><rect width="8" height="8" x="13" y="13" rx="2"/>',
brain:'<circle cx="12" cy="12" r="3"/><path d="M12 3v3"/><path d="M12 18v3"/><path d="M3 12h3"/><path d="M18 12h3"/><path d="m5.6 5.6 2.1 2.1"/><path d="m16.3 16.3 2.1 2.1"/><path d="m5.6 18.4 2.1-2.1"/><path d="m16.3 7.7 2.1-2.1"/>',
mission:'<rect width="7" height="9" x="3" y="3" rx="2"/><rect width="7" height="5" x="14" y="3" rx="2"/><rect width="7" height="9" x="14" y="12" rx="2"/><rect width="7" height="5" x="3" y="16" rx="2"/>',
trail:'<circle cx="6" cy="19" r="3"/><path d="M9 19h8.5a3.5 3.5 0 0 0 0-7h-11a3.5 3.5 0 0 1 0-7H15"/><circle cx="18" cy="5" r="3"/>',
expand:'<path d="M15 3h6v6"/><path d="M9 21H3v-6"/><path d="m21 3-7 7"/><path d="m3 21 7-7"/>',
thumb:'<path d="M7 10v12"/><path d="M15 5.9 14 10h5.8a2 2 0 0 1 1.9 2.6l-2.3 8A2 2 0 0 1 17.5 22H4a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2h2.8a2 2 0 0 0 1.8-1.1L12 2a3.1 3.1 0 0 1 3 3.9Z"/>',
undo:'<path d="M9 14 4 9l5-5"/><path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11"/>',
};
const I = (n, c='') => `<svg class="i ${c}" viewBox="0 0 24 24">${P[n]}</svg>`;
const spin = `<svg class="i" viewBox="0 0 24 24"><circle cx="7" cy="7" r="1.6" fill="currentColor" stroke="none"/><circle cx="17" cy="7" r="1.6" fill="currentColor" stroke="none" opacity=".5"/><circle cx="7" cy="17" r="1.6" fill="currentColor" stroke="none" opacity=".5"/><circle cx="17" cy="17" r="1.6" fill="currentColor" stroke="none"/></svg>`;
const H = (k) => ({codex:'<span class="hmark h-codex">Cx</span>',claude:'<span class="hmark h-claude">Cl</span>',oc:'<span class="hmark h-oc">Oc</span>'})[k];
const page = (body, extra='') => `<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="base.css"><style>${extra}</style></head><body>${body}</body></html>`;

const sidebar = (sel='conv') => `
<aside class="side">
  <div class="tb">${I('panel')}<span class="sp"></span>${I('left','s')}${I('right','s')}</div>
  <div class="newchat"><span class="btn" style="flex:1">${I('pen','s')} New chat <kbd>⌘N</kbd></span><span class="ibtn">${I('search','s')}</span></div>
  <div class="nav ${sel==='apps'?'on':''}">${I('grid')} Apps <span class="cnt">12</span></div>
  <div class="nav ${sel==='mission'?'on':''}">${I('mission')} Mission Control</div>
  <div class="nav ${sel==='memory'?'on':''}">${I('brain')} Memory</div>
  <div class="sect"><span class="dot link"></span> Active <span class="cnt">2</span></div>
  <div class="chat ${sel==='conv'?'on':''}"><div class="grow"><div class="t">Review PR #1240 against main</div><div class="m"><span class="dot ok"></span>working · 6m</div></div>${H('claude')}</div>
  <div class="chat"><div class="grow"><div class="t">Split the Deck shell polish</div><div class="m"><span class="dot warn"></span>1 worker needs you</div></div>${H('codex')}</div>
  <div class="sect">${I('folder','s')} Projects <span style="flex:1"></span>${I('sliders','s')}${I('plus','s')}</div>
  <div class="proj">${I('down','s')} Build session supervisor <span class="cnt">3</span></div>
  <div class="chat indent"><div class="grow"><div class="t">Event ledger compaction</div><div class="m">2h ago</div></div>${H('codex')}</div>
  <div class="chat indent"><div class="grow"><div class="t">Fix flaky resume test</div><div class="m">yesterday</div></div>${H('oc')}</div>
  <div class="proj">${I('down','s')} Polish the Deck shell <span class="cnt">2</span></div>
  <div class="chat indent"><div class="grow"><div class="t">Dock work pane</div><div class="m"><span class="dot ok"></span>2 agents working</div></div>${H('claude')}</div>
  <div class="proj">${I('right','s')} Add event ledger <span class="cnt">0</span></div>
  <div class="foot ${sel==='settings'?'on':''}"><span class="avatar">AK</span><span style="flex:1">Settings</span><span class="chip bare" style="padding:0">${I('chart','s')} 63%</span></div>
</aside>`;

const composer = (ph='Ask anything, @ to mention, / for commands', running=false) => `
<div class="composer"><div class="ph">${ph}</div>
 <div class="row"><span class="ctl" style="padding-left:0">${I('plus')}</span><span class="ctl">${H('claude').replace('hmark','hmark" style="width:18px;height:18px;font-size:8px')} Claude Opus · High ${I('down','s')}</span><span class="ctl">${I('wrench','s')} Tools ${I('down','s')}</span>
 <span class="sp"></span><span class="ctl">${I('shield','s')} Ask first ${I('down','s')}</span><span class="ctl">${I('mic')}</span>
 <span class="send">${running?'<svg class="i" viewBox="0 0 24 24"><rect x="7" y="7" width="10" height="10" rx="2.5" fill="currentColor" stroke="none"/></svg>':I('up')}</span></div></div>`;

const ctxRow = `<div class="ctx"><span class="chip">${I('folder','s')} bridge-harness ${I('down','s')}</span><span class="chip">${I('branch','s')} main ${I('down','s')}</span><span class="chip">${I('flow','s')} Work on branch ${I('down','s')}</span><span style="flex:1"></span><span class="seg"><span class="on">Orchestrator</span><span>Direct</span></span></div>`;

/* 01 welcome */
writeFileSync('/tmp/redesign/mock/01-welcome.html', page(`<div class="app">${sidebar('none')}
<main class="main"><div class="top">${I('panel')}<span class="title">New chat</span></div>
 <div class="col" style="margin-top:170px">
  <h1 style="text-align:center;font-size:34px;margin-bottom:28px">What should we build?</h1>
  ${composer()}
  ${ctxRow}
  <div style="margin-top:56px;display:flex;align-items:center;padding:0 6px"><span class="label">Recent projects</span><span style="flex:1"></span><span class="btn ghost sm">${I('plus','s')} Add project</span></div>
  <div class="card" style="margin-top:8px;padding:6px">
   ${[['Build session supervisor','bridge/session-supervisor','3 chats · 4 changed'],['Polish the Deck shell','bridge/deck-shell','2 chats · 7 changed'],['Add event ledger','bridge/event-ledger','clean']].map(([a,b,c],i)=>`<div class="prow" style="border-radius:10px;${i==1?'background:var(--row)':''}">${I('folder')}<span class="tx">${a}</span><span class="mono muted">${b}</span><span style="flex:1"></span><span class="muted" style="font-size:12.5px">${c}</span></div>`).join('')}
  </div>
 </div></main></div>`));

/* transcript pieces */
const transcript = `
 <div class="bubble"><a class="ref">${I('pr','s')} bridge-harness#1240</a> Review this PR against fresh main and leave inline comments for me.</div>
 <div class="card plan" style="margin-top:22px">
  <div class="it">${I('check')} Read the contract, issue and Cloud API</div>
  <div class="it">${I('check')} Inspect the full PR diff and engine code</div>
  <div class="it now">${spin} Audit races, persistence, auth and protocol</div>
  <div class="it todo">${I('circle')} Verify findings against code and tests</div>
  <div class="it todo">${I('circle')} Post inline comments and summarize</div>
 </div>
 <div class="status" style="margin:12px 4px 26px">Auditing concurrency and persistence <span style="color:var(--faint)">6m 26s</span> ${I('right','s')}</div>
 <p>The writer and the compactor both take <code class="ic">ledger.lock()</code>, but <code class="ic">compact_segment</code> releases it before the rename, so a resumed session can read a half-written segment.</p>
 <div class="card" style="margin:16px 0 18px;overflow:hidden">
  <div style="display:flex;align-items:center;padding:8px 14px;border-bottom:1px solid var(--hair)"><span class="mono muted">rust · bridged/src/ledger.rs:214</span><span style="flex:1"></span><span class="muted">${I('copy','s')}</span></div>
  <pre class="mono" style="padding:14px 16px;line-height:1.7;color:#c9cad3"><span style="color:#7c7d84">// lock is dropped here, before the rename lands</span>
<span style="color:#c792ea">let</span> seg = <span style="color:#82aaff">self</span>.compact_segment(&amp;guard)?;
<span style="color:#c792ea">drop</span>(guard);
fs::rename(&amp;seg.tmp, &amp;seg.path)?;</pre></div>
 <div class="card" style="padding:4px 0">
  <div class="prow" style="padding:9px 14px">${I('alert','s')}<span class="tx">Worker wants to run <code class="ic">cargo test -p bridged</code></span><span style="flex:1"></span><span class="btn sm ghost">Deny</span><span class="btn sm primary">Allow once</span></div>
 </div>`;

/* 02 conversation */
writeFileSync('/tmp/redesign/mock/02-conversation.html', page(`<div class="app">${sidebar('conv')}
<main class="main"><div class="top">${I('panel')}<span class="title">Review PR #1240 against main</span><span class="sub">bridge-harness · main</span><span class="sp"></span><span class="chip">${I('pr','s')} #1240 <span class="add">+412</span><span class="del">−88</span></span><span class="ibtn bare">${I('panelr')}</span><span class="ibtn bare">${I('more')}</span></div>
 <div class="col" style="margin-top:18px;width:740px">${transcript}</div>
 <div style="position:absolute;bottom:20px;left:0;right:0"><div class="col" style="width:760px;position:relative">
  <span class="ibtn" style="position:absolute;top:-50px;left:50%;transform:translateX(-50%)">${I('arrowdown','s')}</span>
  ${composer('Steer this chat, @ to mention, / for commands', true)}</div></div>
</main></div>`));

/* 03 conversation with inspector */
const inspector = `
<div class="pane" style="position:absolute;top:56px;right:14px;width:300px;padding:6px 0">
 <div class="h">Overview <span style="flex:1"></span>${I('more','s')}</div>
 ${[['review','Review'],['file','Files'],['term','Terminal'],['globe','Browser'],['puzzle','Plugins']].map(([i,t])=>`<div class="prow" style="margin:0 6px;border-radius:10px;padding:7px 10px">${I(i)}<span class="t2">${t}</span>${t==='Plugins'?`<span style="flex:1"></span>${I('right','s')}`:''}</div>`).join('')}
 <div class="divider"></div>
 <div class="h">Pull requests <span class="cnt" style="margin-left:0">4</span></div>
 <div class="prow"><span style="color:var(--ok)">${I('pr','s')}</span><span class="tx">#1240</span><span class="tt">feat(ledger): segment compaction</span></div>
 <div class="prow"><span style="color:var(--merged)">${I('merge','s')}</span><span class="tx">#1235</span><span class="tt">feat(notes): a change log a second…</span></div>
 <div class="prow"><span style="color:var(--merged)">${I('merge','s')}</span><span class="tx">#1231</span><span class="tt">fix(browser): clamp webview bounds</span></div>
 <div class="prow"><span style="color:var(--danger)">${I('pr','s')}</span><span class="tx">#1228</span><span class="tt">test: freeze resume snapshot</span></div>
 <div class="prow muted" style="font-size:12.5px">See all</div>
 <div class="divider"></div>
 <div class="prow" style="padding:8px 14px"><span class="label">Workers</span><span class="cnt" style="margin-left:6px">3</span><span style="flex:1"></span>${I('right','s')}</div>
 <div class="divider"></div>
 <div class="prow" style="padding:8px 14px"><span class="label">Background tasks</span><span class="cnt" style="margin-left:6px">2</span><span style="flex:1"></span>${I('right','s')}</div>
</div>`;
writeFileSync('/tmp/redesign/mock/03-inspector.html', page(`<div class="app">${sidebar('conv')}
<main class="main"><div class="top">${I('panel')}<span class="title">Review PR #1240 against main</span><span class="sub">bridge-harness · main</span><span class="sp"></span><span class="ibtn bare" style="background:var(--row);border-radius:99px">${I('panelr')}</span><span class="ibtn bare">${I('more')}</span></div>
 <div style="width:740px;margin:18px 0 0 60px">${transcript}
  <div class="card" style="margin-top:18px;display:flex;align-items:center;gap:10px;padding:8px 8px 8px 16px"><span class="t2">${I('file','s')}</span><span class="t2">6 files changed</span><span class="add">+412</span><span class="del">−88</span>${I('right','s')}<span style="flex:1"></span><span class="btn sm">${I('review','s')} Review</span></div>
 </div>
 ${inspector}
</main></div>`));

/* 04 changes pane expanded */
const diffLine = (n, t, k='') => `<div style="display:flex;${k==='a'?'background:rgba(111,164,91,.10)':k==='d'?'background:rgba(224,96,90,.10)':''}"><span style="width:44px;text-align:right;padding-right:12px;color:var(--faint)">${n}</span><span style="width:16px;color:${k==='a'?'var(--ok)':k==='d'?'var(--danger)':'var(--faint)'}">${k==='a'?'+':k==='d'?'−':' '}</span><span style="color:#c9cad3;white-space:pre">${t}</span></div>`;
writeFileSync('/tmp/redesign/mock/04-changes.html', page(`<div class="app">${sidebar('conv')}
<main class="main" style="flex-direction:row">
 <div style="flex:1;min-width:0"><div class="top">${I('panel')}<span class="title">Review PR #1240</span><span class="sp"></span></div>
  <div style="padding:18px 28px 0 40px">${transcript.split('<div class="card" style="margin:16px')[0]}</div></div>
 <div class="pane" style="width:640px;margin:12px 14px 14px 0;display:flex;flex-direction:column;overflow:hidden">
  <div style="display:flex;align-items:center;gap:6px;padding:10px 12px">
   <span class="seg"><span class="on">${'Changes'}</span><span>Files</span><span>Terminal</span><span>Browser</span><span>Tasks</span></span><span style="flex:1"></span><span class="ibtn bare">${I('expand','s')}</span><span class="ibtn bare">${I('x','s')}</span></div>
  <div style="padding:6px 16px 10px;display:flex;align-items:baseline;gap:10px"><h2 style="font-size:17px">6 files changed</h2><span class="add">+412</span><span class="del">−88</span><span style="flex:1"></span><span class="seg"><span class="on">This chat</span><span>All uncommitted</span></span></div>
  <div style="padding:0 12px">
   ${[['bridged/src/ledger.rs','+184','−41',1],['bridged/src/compact.rs','+96','−12'],['bridged/tests/resume.rs','+88','−0'],['src/protocol/ledger.ts','+44','−35']].map(([f,a,d,on])=>`<div class="prow" style="border-radius:10px;${on?'background:var(--row)':''}">${I('file','s')}<span class="mono tx">${f}</span><span style="flex:1"></span><span class="add mono">${a}</span><span class="del mono">${d}</span></div>`).join('')}
  </div>
  <div class="card" style="margin:12px;flex:1;overflow:hidden;background:#111113">
   <div style="display:flex;align-items:center;gap:8px;padding:9px 14px;border-bottom:1px solid var(--hair)"><span class="mono tx">bridged/src/ledger.rs</span><span class="cnt" style="margin-left:4px">rust</span><span style="flex:1"></span><span class="btn sm ghost">${I('pen','s')} Edit</span><span class="btn sm">${I('check','s')} Viewed</span></div>
   <div class="mono" style="padding:10px 0;line-height:1.85">
    <div style="color:var(--muted);padding:2px 16px 6px">@@ -208,9 +208,14 @@ impl Ledger</div>
    ${diffLine(208,'    pub fn compact(&amp;self) -> Result&lt;()&gt; {')}
    ${diffLine(209,'        let guard = self.lock()?;')}
    ${diffLine(210,'        let seg = self.compact_segment(&amp;guard)?;')}
    ${diffLine(211,'        drop(guard);','d')}
    ${diffLine(211,'        seg.fsync()?;','a')}
    ${diffLine(212,'        fs::rename(&amp;seg.tmp, &amp;seg.path)?;')}
    ${diffLine(213,'        self.publish(seg.id, &amp;guard)?;','a')}
    ${diffLine(214,'        drop(guard);','a')}
    ${diffLine(215,'        Ok(())')}
    ${diffLine(216,'    }')}
   </div>
   <div style="margin:6px 16px;padding:10px 12px;border-radius:12px;background:var(--surface);border:1px solid var(--hair-2)"><div style="display:flex;gap:8px;align-items:center;margin-bottom:4px">${H('claude')}<span class="tx" style="font-size:13px">Review comment · line 213</span></div><span style="font-size:13.5px;color:var(--text-2)">Publishing under the guard closes the window where resume reads a half-written segment.</span></div>
  </div>
 </div>
</main></div>`));

/* 05 launcher */
const tile = (i,t,n='') => `<div style="display:flex;flex-direction:column;align-items:center;gap:8px;width:96px"><div style="position:relative;width:52px;height:52px;border-radius:16px;background:var(--row);border:1px solid var(--hair-2);display:grid;place-items:center;color:var(--text)">${I(i,'l')}${n?`<span style="position:absolute;top:-6px;right:-6px;background:var(--link);color:#0b0b0c;font-size:10.5px;font-weight:700;border-radius:99px;padding:0 6px;line-height:18px">${n}</span>`:''}</div><span style="font-size:12.5px;color:var(--text-2)">${t}</span></div>`;
writeFileSync('/tmp/redesign/mock/05-launcher.html', page(`<div class="app">${sidebar('apps')}
<main class="main"><div class="top">${I('panel')}<span class="title">New chat</span></div>
 <div class="col" style="margin-top:170px;opacity:.5">${composer()}</div></main></div>
<div class="scrim"></div>
<div class="pane" style="position:absolute;left:50%;top:110px;transform:translateX(-50%);width:640px;border-radius:22px;background:#121215;border-color:var(--hair-2);box-shadow:0 30px 80px rgba(0,0,0,.6);padding:10px">
 <div style="display:flex;align-items:center;gap:10px;height:46px;padding:0 14px;border-radius:999px;background:var(--surface);border:1px solid var(--hair-2)">${I('search')}<span class="muted" style="font-size:15px">Search apps, chats and actions</span><span style="flex:1"></span><kbd style="margin:0">esc</kbd></div>
 <div class="label" style="padding:16px 14px 6px">Needs you</div>
 ${[['trail','Trails','2 waiting for you','2'],['flow','Workflows','1 waiting for you','1'],['brain','Memory','9 to review','9']].map(([i,t,s,n],k)=>`<div class="prow" style="border-radius:12px;padding:9px 14px;${k==0?'background:var(--row)':''}">${I(i)}<span class="tx">${t}</span><span class="muted">${s}</span><span style="flex:1"></span><span class="cnt">${n}</span></div>`).join('')}
 <div class="label" style="padding:16px 14px 10px">Apps</div>
 <div style="display:flex;flex-wrap:wrap;gap:16px 8px;padding:0 6px 12px">
  ${tile('notes','Notes')}${tile('trail','Trails','2')}${tile('pr','Pulls')}${tile('review','Reviews')}${tile('flow','Workflows','1')}${tile('brain','Memory','9')}${tile('mission','Mission Control')}${tile('term','Terminals')}${tile('chart','Usage')}${tile('folder','Projects')}${tile('bot','Agents')}${tile('bag','Store')}
 </div>
 <div style="display:flex;gap:16px;padding:10px 14px 4px;border-top:1px solid var(--hair);font-size:12px;color:var(--muted)"><span><kbd style="margin:0">↑↓</kbd> Move</span><span><kbd style="margin:0">↵</kbd> Open</span><span><kbd style="margin:0">⌘P</kbd> Pin to sidebar</span></div>
</div>`));

/* 06 settings */
const srow = (t,s,ctl) => `<div style="display:flex;align-items:center;gap:16px;padding:14px 18px"><div style="flex:1"><div class="tx" style="font-size:14px">${t}</div><div class="muted" style="font-size:12.5px;margin-top:2px">${s}</div></div>${ctl}</div>`;
const theme = (n,on,bg) => `<div style="flex:1;border-radius:16px;padding:8px;border:1px solid ${on?'#e8e8ea':'var(--hair-2)'};background:var(--surface)"><div style="height:74px;border-radius:10px;background:${bg};border:1px solid var(--hair)"></div><div style="display:flex;align-items:center;gap:8px;padding:10px 4px 2px"><span style="width:14px;height:14px;border-radius:99px;border:1.5px solid ${on?'#fff':'#55565c'};display:grid;place-items:center">${on?'<span style="width:6px;height:6px;border-radius:99px;background:#fff"></span>':''}</span><span class="tx" style="font-size:13px">${n}</span></div></div>`;
writeFileSync('/tmp/redesign/mock/06-settings.html', page(`<div class="app">
<aside class="side" style="width:250px"><div class="tb">${I('panel')}</div>
 <div class="nav">${I('left','s')} Back to app</div>
 <div style="margin:8px 0 6px;display:flex;align-items:center;gap:8px;height:34px;padding:0 12px;border-radius:999px;background:var(--surface);border:1px solid var(--hair-2);color:var(--muted)">${I('search','s')} Search settings</div>
 <div class="sect">Basics</div>
 ${[['user','Account'],['monitor','General',1],['bell','Notifications'],['mic','Voice']].map(([i,t,on])=>`<div class="nav ${on?'on':''}">${I(i)} ${t}</div>`).join('')}
 <div class="sect">Agents and models</div>
 ${[['spark','Models'],['bot','Your agents'],['shield','Permissions'],['key','API keys']].map(([i,t])=>`<div class="nav">${I(i)} ${t}</div>`).join('')}
 <div class="sect">Data</div>
 ${[['import','Import'],['archive','Archived chats']].map(([i,t])=>`<div class="nav">${I(i)} ${t}</div>`).join('')}
</aside>
<main class="main"><div style="width:720px;margin:64px auto 0">
 <h1>General</h1><div class="muted" style="margin:6px 0 26px">How Bridge looks, its zoom level, and what a conversation shows.</div>
 <div style="display:flex;align-items:baseline;margin-bottom:10px"><h2>Appearance</h2><span style="flex:1"></span><span class="muted" style="font-size:12.5px">Follows macOS by default</span></div>
 <div style="display:flex;gap:12px;margin-bottom:28px">${theme('Match macOS',0,'linear-gradient(90deg,#f4f4f2 50%,#141417 50%)')}${theme('Paper',0,'#f4f4f2')}${theme('Graphite',1,'#0b0b0c')}</div>
 <h2 style="margin-bottom:10px">Window</h2>
 <div class="card" style="margin-bottom:28px">
  ${srow('Window background','Solid, or tinted by your desktop','<span class="seg"><span class="on">Solid</span><span>Vibrancy</span></span>')}
  <div class="divider" style="margin:0 18px"></div>
  ${srow('Window zoom','Scales the whole window, like ⌘+ in a browser','<span class="seg"><span>−</span><span class="on">100%</span><span>+</span></span>')}
 </div>
 <h2 style="margin-bottom:10px">Conversation</h2>
 <div class="card">
  ${srow('Show thinking','Show the text an agent shares while it works','<span class="toggle on"></span>')}
  <div class="divider" style="margin:0 18px"></div>
  ${srow('Open edit activity automatically','Short activity sections with a file diff stay collapsed until clicked','<span class="toggle"></span>')}
  <div class="divider" style="margin:0 18px"></div>
  ${srow('Density','How much room each transcript row takes','<span class="seg"><span>Compact</span><span class="on">Comfortable</span></span>')}
 </div>
</div></main></div>`));

/* 07 projects */
const pcard = (t,path,meta,chats) => `<div class="card" style="padding:16px;border-radius:18px;display:flex;flex-direction:column;gap:10px">
 <div style="display:flex;align-items:center;gap:10px"><span style="width:34px;height:34px;border-radius:11px;background:var(--row);border:1px solid var(--hair-2);display:grid;place-items:center;color:var(--text-2)">${I('folder')}</span><div><div class="tx" style="font-weight:500">${t}</div><div class="mono muted" style="font-size:11.5px">${path}</div></div><span style="flex:1"></span><span class="muted">${I('more','s')}</span></div>
 <div style="display:flex;gap:6px">${meta}</div>
 <div style="background:var(--ground);border:1px solid var(--hair);border-radius:12px;padding:4px">${chats}</div>
 <span class="btn sm ghost" style="align-self:flex-start;padding-left:4px">${I('plus','s')} New chat</span></div>`;
const pchat = (t,s,h) => `<div class="prow" style="border-radius:9px;padding:6px 10px">${s}<span class="t2 tt">${t}</span><span style="flex:1"></span>${H(h)}</div>`;
writeFileSync('/tmp/redesign/mock/07-projects.html', page(`<div class="app">${sidebar('none')}
<main class="main"><div class="top">${I('panel')}<span class="title">Projects</span></div>
 <div style="padding:30px 56px 0">
 <div style="display:flex;align-items:center;margin-bottom:22px"><h1>Projects</h1><span style="flex:1"></span><span class="chip" style="height:34px;padding:0 14px;margin-right:8px">${I('search','s')} Filter</span><span class="btn primary">${I('plus','s')} New project</span></div>
 <div style="display:grid;grid-template-columns:repeat(3,1fr);gap:16px">
  ${pcard('Build session supervisor','~/bridge/session-supervisor','<span class="chip">'+I('branch','s')+' main</span><span class="chip"><span class="add">+284</span> <span class="del">−31</span></span>', pchat('Event ledger compaction','<span class="dot ok"></span>','codex')+pchat('Fix flaky resume test','<span class="dot"></span>','oc')+pchat('Supervisor restart policy','<span class="dot"></span>','claude'))}
  ${pcard('Polish the Deck shell','~/bridge/deck-shell','<span class="chip">'+I('branch','s')+' deck-shell</span><span class="chip"><span class="add">+612</span> <span class="del">−88</span></span>', pchat('Dock work pane','<span class="dot warn"></span>','claude')+pchat('Sidebar running section','<span class="dot ok"></span>','codex'))}
  ${pcard('Add event ledger','~/bridge/event-ledger','<span class="chip">'+I('branch','s')+' main</span><span class="chip">clean</span>', '<div class="muted" style="padding:10px;font-size:13px">No chats here yet.</div>')}
 </div></div></main></div>`));

/* 08 memory */
const mrow = (t,k,meta) => `<div style="padding:12px 16px"><div class="tx" style="font-size:14px">${t}</div><div style="display:flex;gap:8px;align-items:center;margin-top:5px"><span class="cnt" style="margin:0">${k}</span><span class="muted" style="font-size:12px">${meta}</span></div></div>`;
writeFileSync('/tmp/redesign/mock/08-memory.html', page(`<div class="app">${sidebar('memory')}
<main class="main"><div class="top">${I('panel')}<span class="title">Memory</span></div>
 <div style="width:760px;margin:24px auto 0">
 <div style="display:flex;align-items:center;margin-bottom:18px"><h1>Memory</h1><span style="flex:1"></span><span class="muted" style="font-size:13px;margin-right:10px">Use in new chats</span><span class="toggle on"></span></div>
 <div style="display:flex;align-items:center;gap:10px;margin-bottom:16px"><span class="seg"><span class="on">Memories 6</span><span>Review 9</span><span>Activity</span><span>Insights</span></span></div>
 <div class="composer" style="padding:12px 12px 12px 18px;border-radius:18px;box-shadow:none;display:flex;align-items:center;margin-bottom:14px"><span class="muted" style="flex:1;font-size:14px">Tell Bridge something to remember about you or how you work</span><span class="send" style="width:30px;height:30px">${I('up','s')}</span></div>
 <div style="display:flex;gap:8px;align-items:center;margin-bottom:12px"><span class="chip" style="height:32px;flex:1;padding:0 14px">${I('search','s')} Search memories</span><span class="seg"><span class="on">All</span><span>Preferences</span><span>Facts</span><span>Decisions</span></span></div>
 <div class="card" style="border-radius:16px">
  ${mrow('Uses bun, not npm, for this repo’s install, dev, test and build scripts.','Fact','Aug 24 · 94% confident · recalled 21×')}<div class="divider" style="margin:0 16px"></div>
  ${mrow('Every issue needs a For humans and a For agents section.','Constraint','Aug 24 · 98% confident · recalled 13×')}<div class="divider" style="margin:0 16px"></div>
  ${mrow('Works in IST (UTC+5:30); schedule time-bound work against that.','Preference','Aug 24 · 92% confident · recalled 9×')}<div class="divider" style="margin:0 16px"></div>
  ${mrow('Prefers rendered visual mockups over ASCII wireframes for design work.','Preference','Sep 02 · 90% confident · recalled 6×')}<div class="divider" style="margin:0 16px"></div>
  ${mrow('Styles only with Tailwind v4 utilities and tokens in src/index.css.','Decision','Aug 21 · 96% confident · recalled 18×')}
 </div></div></main></div>`));

/* 09 mission control */
const tileMC = (t,h,state,lines,color,extra='') => `<div class="card" style="border-radius:18px;padding:14px;display:flex;flex-direction:column;gap:10px;position:relative;overflow:hidden">
 <div style="display:flex;align-items:center;gap:10px">${H(h)}<div style="min-width:0"><div class="tx" style="font-weight:500;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${t}</div><div class="muted" style="font-size:12px">${state}</div></div><span style="flex:1"></span><span class="dot ${color}"></span></div>
 <div style="background:var(--ground);border:1px solid var(--hair);border-radius:12px;padding:10px 12px;font-size:13px;line-height:1.7;color:var(--text-2);flex:1">${lines}</div>${extra}</div>`;
writeFileSync('/tmp/redesign/mock/09-mission.html', page(`<div class="app">${sidebar('mission')}
<main class="main"><div class="top">${I('panel')}<span class="title">Mission Control</span><span class="chip" style="margin-left:8px"><span class="dot ok"></span>3 working</span><span class="chip"><span class="dot warn"></span>1 needs you</span><span class="sp"></span><span class="seg"><span class="on">Auto</span><span>1</span><span>2</span><span>4</span><span>6</span></span><span class="btn sm" style="margin-left:6px">${I('plus','s')} New chat</span></div>
 <div style="display:grid;grid-template-columns:1fr 1fr;grid-template-rows:1fr 1fr;gap:14px;padding:6px 18px 18px;height:836px">
  ${tileMC('Review PR #1240 against main','claude','Working · 6m 26s',`${spin.replace('class="i"','class="i s"')} Auditing races and persistence<br><span class="muted">Read 14 files · ran 3 commands</span>`,'ok')}
  ${tileMC('Dock work pane','codex','Needs you · 1m','<span class="tx">Wants to run</span> <code class="ic">bun install</code><br><span class="muted">in ~/bridge/deck-shell</span>','warn',`<div style="display:flex;gap:8px;justify-content:flex-end"><span class="btn sm ghost">Deny</span><span class="btn sm primary">Allow once</span></div>`)}
  ${tileMC('Sidebar running section','codex','Working · 3m','Editing <code class="ic">BridgeSidebar.tsx</code><br><span class="muted">+64 −18 across 2 files</span>','ok')}
  ${tileMC('Event ledger compaction','oc','Done · 12m','Opened <a class="ref">'+I('pr','s')+' #1240</a><br><span class="muted">All 301 tests passing</span>','link')}
 </div></main></div>`));

/* 10 usage popover */
const bar = (pct,c='var(--text-2)') => `<div style="height:6px;border-radius:99px;background:#222225;overflow:hidden;margin:6px 0 4px"><div style="width:${pct}%;height:100%;border-radius:99px;background:${c}"></div></div>`;
const uline = (t,pct,reset,c) => `<div style="padding:6px 0"><div style="display:flex;font-size:13px"><span class="tx">${t}</span><span style="flex:1"></span><span class="muted">${pct}% used</span></div>${bar(pct,c)}<div class="muted" style="font-size:11.5px">resets ${reset}</div></div>`;
writeFileSync('/tmp/redesign/mock/10-usage.html', page(`<div class="app">${sidebar('none')}
<main class="main"><div class="top">${I('panel')}<span class="title">New chat</span></div>
 <div class="col" style="margin-top:170px;opacity:.55"><h1 style="text-align:center;font-size:34px;margin-bottom:28px">What should we build?</h1>${composer()}</div></main></div>
<div class="pane" style="position:absolute;left:14px;bottom:58px;width:340px;border-radius:20px;background:#121215;border-color:var(--hair-2);box-shadow:0 24px 70px rgba(0,0,0,.6);padding:14px 16px">
 <div style="display:flex;align-items:center;gap:8px;margin-bottom:8px"><h2>Usage</h2><span class="cnt" style="margin-left:2px">healthy</span><span style="flex:1"></span><span class="ibtn bare">${I('expand','s')}</span><span class="ibtn bare">${I('x','s')}</span></div>
 <div class="card" style="background:var(--surface);padding:10px 12px;border-radius:14px;margin-bottom:10px"><div style="display:flex;align-items:center;gap:8px;margin-bottom:2px">${H('codex')}<span class="tx" style="font-weight:500">Codex</span><span class="muted" style="font-size:12px;margin-left:auto">plus</span></div>${uline('5-hour',4,'in 3h 59m','var(--text-2)')}${uline('Weekly',63,'in 2d 23h','var(--warn)')}</div>
 <div class="card" style="background:var(--surface);padding:10px 12px;border-radius:14px;margin-bottom:10px"><div style="display:flex;align-items:center;gap:8px;margin-bottom:2px">${H('claude')}<span class="tx" style="font-weight:500">Claude</span><span class="muted" style="font-size:12px;margin-left:auto">max</span></div>${uline('5-hour',27,'in 1h 50m','var(--text-2)')}${uline('Weekly',41,'in 4d 23h','var(--text-2)')}</div>
 <div style="display:flex;align-items:center;gap:8px;padding:2px 2px 0"><span class="muted" style="font-size:12.5px">2 resets banked</span><span style="flex:1"></span><span class="btn sm">Use reset</span></div>
</div>`));
console.log('built');
