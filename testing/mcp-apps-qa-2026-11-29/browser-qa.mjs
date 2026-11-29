const { chromium, webkit } = await import(process.env.BRIDGE_PLAYWRIGHT_MODULE ?? 'playwright');
import { mkdir, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const dir = path.dirname(fileURLToPath(import.meta.url));
const engineName = process.argv[2] || 'chromium';
const engine = engineName === 'webkit' ? webkit : chromium;
const base = process.env.BRIDGE_QA_BASE_URL ?? 'http://127.0.0.1:1420';
const browser = await engine.launch({headless:true});
const context = await browser.newContext({viewport:{width:1440,height:1000}, reducedMotion:'reduce'});
const page = await context.newPage();
page.setDefaultTimeout(10000);
const results = [], errors = [], requests = [];
page.on('pageerror', e=>errors.push(e.message));
page.on('request', r=>requests.push(r.url()));
const record = (name, data)=>{results.push({name,...data}); console.log(JSON.stringify({name,...data}));};
const shot = async name=>{await mkdir(path.join(dir,'screenshots',engineName),{recursive:true});await page.screenshot({path:path.join(dir,'screenshots',engineName,`${name}.png`)});};
async function run(name, fn) {try {await fn();} catch(e){record(name,{error:e.stack});await shot(`${name}-error`).catch(()=>{});}}
const appFrame = card=>card.locator(':scope > iframe').contentFrame().locator('iframe').contentFrame();
async function loadChat() {await page.goto(base);await page.getByText('New chat',{exact:true}).first().click();await page.locator('[data-personal-app-state=preview]').waitFor();}
async function isolated(component, props, extra='') {
  await page.goto(base);
  await page.evaluate(async({component,props,extra})=>{
    const React=(await import('/node_modules/.vite/deps/react.js')).default;
    const {createRoot}=await import('/node_modules/.vite/deps/react-dom_client.js');
    const exported=await import(`/src/${component.path}`);
    const element=document.createElement('div');element.id='qa-root';element.className='fixed inset-0 z-50 overflow-auto bg-background p-6';
    document.body.append(element);
    const root=createRoot(element);window.__qaRoot=root;window.__qaReact=React;window.__qaComponent=exported[component.name];
    if(extra) await new Function('return (async()=>{'+extra+'})()')();
    window.__qaRender=(p)=>root.render(React.createElement(exported[component.name],p));
    window.__qaRender(props);
  },{component,props,extra});
}

await run('preview-happy-path',async()=>{
  await loadChat();const card=page.locator('[data-personal-app-state=preview]');await card.scrollIntoViewIfNeeded();const app=appFrame(card);
  await app.getByLabel('Name or email').waitFor();
  const prefill=await app.getByLabel('Name or email').inputValue();const start=performance.now();
  await app.getByRole('button',{name:'Find teammate'}).click();await app.getByRole('status').filter({hasText:'Ada Lovelace'}).waitFor();
  const readMs=performance.now()-start;
  await app.getByRole('button',{name:'Preview message'}).click();await app.getByRole('status').filter({hasText:'Nothing was sent'}).waitFor();
  await shot('preview-light');await page.evaluate(()=>document.documentElement.classList.add('dark'));await page.waitForTimeout(100);await shot('preview-dark');
  record('preview-happy-path',{prefill,readMs,preview:true});
});
await run('lazy-form-state',async()=>{
  const card=page.locator('[data-personal-app-state=preview]');const app=appFrame(card);await app.getByLabel('Message',{exact:true}).fill('UNSENT QA DRAFT: keep this text');
  await shot('lazy-form-before');
  const scroll=await card.evaluate(el=>{let p=el.parentElement;while(p){if(p.scrollHeight>p.clientHeight+500&&/(auto|scroll)/.test(getComputedStyle(p).overflowY)){const data={scrollHeight:p.scrollHeight,height:p.clientHeight,before:p.scrollTop};p.scrollTop=0;return data;}p=p.parentElement;}return null;});
  await page.waitForTimeout(350);const unmounted=await card.locator(':scope > iframe').count()===0;
  await card.scrollIntoViewIfNeeded();await app.getByLabel('Message',{exact:true}).waitFor();
  const after=await app.getByLabel('Message',{exact:true}).inputValue();await shot('lazy-form-after');
  record('lazy-form-state',{scroll,unmounted,after,lost:after!=='UNSENT QA DRAFT: keep this text'});
});
await run('saved-approval-and-store',async()=>{
  await page.goto(base);await page.getByRole('button',{name:/^Apps,/}).click();await page.getByRole('dialog',{name:'Apps',exact:true}).getByText('Slack DM',{exact:true}).click();
  const card=page.locator('[data-personal-app-state=open]');const app=appFrame(card);await app.getByLabel('Name or email').fill('Ada');await app.getByRole('button',{name:'Preview message'}).click();
  const approval=page.getByRole('dialog',{name:'Confirm connector action'});await approval.waitFor();await shot('approval');
  const exact=await approval.getByLabel('Exact arguments').innerText();await approval.getByRole('button',{name:'Cancel',exact:true}).click();
  await app.getByRole('status').filter({hasText:'declined'}).waitFor();
  await app.getByRole('button',{name:'Preview message'}).click();await approval.getByRole('button',{name:'Send',exact:true}).click();await app.getByRole('status').filter({hasText:'Sent (demo)'}).waitFor();
  record('saved-approval-and-store',{exact,cancel:true,send:true});
  await page.getByRole('button',{name:/^Apps,/}).click();await page.getByRole('dialog',{name:'Apps',exact:true}).getByText('Store',{exact:true}).click();
  const row=page.locator('[data-personal-app=slack-dm]');await row.waitFor();await row.getByRole('button',{name:'Pin Slack DM',exact:true}).click();await row.getByRole('button',{name:'Unpin Slack DM',exact:true}).waitFor();
  await row.getByRole('button',{name:'Turn Slack DM off',exact:true}).click();await row.getByRole('button',{name:'Turn Slack DM on',exact:true}).waitFor();
  await page.getByRole('button',{name:/^Apps,/}).click();const absent=await page.getByRole('dialog',{name:'Apps',exact:true}).getByText('Slack DM',{exact:true}).count()===0;await page.keyboard.press('Escape');
  await row.getByRole('button',{name:'Turn Slack DM on',exact:true}).click();await row.getByRole('button',{name:'Open Slack DM',exact:true}).waitFor();
  await row.getByRole('button',{name:'Delete Slack DM',exact:true}).click();await shot('delete-confirmation');
  const cancel=await row.getByRole('button',{name:'Cancel',exact:true}).count();
  await row.getByRole('button',{name:'Cancel',exact:true}).click();
  record('store-lifecycle',{pin:true,toggle:true,offAbsentFromLauncher:absent,deleteConfirmation:cancel>0});
});
await run('visual-smoke',async()=>{
  await loadChat();const cards=page.locator('[data-visual-state=drawn]');record('visual-count',{count:await cards.count()});
  if(!await cards.count())return;const card=cards.first();await card.scrollIntoViewIfNeeded();const frame=card.locator(':scope > iframe').contentFrame();await frame.locator('body').waitFor();
  await shot('visual-inline');await card.getByRole('button',{name:'Expand visual'}).click();await page.getByRole('button',{name:'Exit fullscreen'}).waitFor();await shot('visual-expanded');await page.keyboard.press('Escape');
  record('visual-smoke',{inline:true,expand:true,collapse:true});
});
await run('cold-frame-latency',async()=>{
  const samples=[];
  for(let i=0;i<8;i++){
    await page.goto(base);await page.getByRole('button',{name:/^Apps,/}).click();const target=page.getByRole('dialog',{name:'Apps',exact:true}).getByText('Slack DM',{exact:true});
    const started=performance.now();await target.click();await appFrame(page.locator('[data-personal-app-state=open]')).getByLabel('Message',{exact:true}).waitFor();samples.push(performance.now()-started);
  }
  record('cold-frame-latency',{n:samples.length,ms:samples});
});
await run('slow-surface-open',async()=>{
  await page.goto(base);await page.evaluate(async()=>{const {bridgeApi}=await import('/src/api.ts');const original=bridgeApi.openPersonalAppSurface;bridgeApi.openPersonalAppSurface=async(...args)=>{await new Promise(r=>setTimeout(r,2000));return original(...args)};});
  await page.getByRole('button',{name:/^Apps,/}).click();await page.getByRole('dialog',{name:'Apps',exact:true}).getByText('Slack DM',{exact:true}).click();await page.waitForTimeout(300);await shot('slow-opening');
  const loading=await page.locator('[data-personal-app-surface]').innerText();record('slow-surface-open',{loading,hasSkeleton:await page.locator('[data-personal-app-surface] [data-slot=skeleton]').count()});
  await page.locator('[data-personal-app-state=open]').waitFor();
});
await run('surface-error-recovery',async()=>{
  await page.goto(base);await page.evaluate(async()=>{const {bridgeApi}=await import('/src/api.ts');bridgeApi.openPersonalAppSurface=async()=>{throw new Error('QA: MCP connection was interrupted; retry now')};});
  await page.getByRole('button',{name:/^Apps,/}).click();await page.getByRole('dialog',{name:'Apps',exact:true}).getByText('Slack DM',{exact:true}).click();await page.getByText('QA: MCP connection was interrupted; retry now').waitFor();
  await shot('surface-error');record('surface-error-recovery',{text:await page.locator('[data-personal-app-surface]').innerText(),buttons:await page.locator('[data-personal-app-surface]').getByRole('button').allTextContents()});
});
await run('concurrent-writes',async()=>{
  await page.goto(base);await page.evaluate(async()=>{
    const {bridgeApi}=await import('/src/api.ts');const original=bridgeApi.getPersonalAppOpen;const call=bridgeApi.callPersonalAppTool;
    bridgeApi.getPersonalAppOpen=async(...args)=>{const data=await original(...args);data.viewHtml=`<h2>Concurrent write probe</h2><button id="both">Send two requests</button><pre id="result" role="status"></pre><script>
    let id=0;const pending=new Map();const out=document.getElementById('result');const call=(method,params)=>new Promise((resolve,reject)=>{const key=++id;pending.set(key,{resolve,reject});parent.postMessage({jsonrpc:'2.0',id:key,method,params},'*')});
    addEventListener('message',e=>{const m=e.data;if(pending.has(m.id)){const p=pending.get(m.id);pending.delete(m.id);m.error?p.reject(Error(m.error.message)):p.resolve(m.result)}});
    call('ui/initialize',{appInfo:{name:'qa',version:'1'},appCapabilities:{},protocolVersion:'2026-01-26'}).then(()=>{parent.postMessage({jsonrpc:'2.0',method:'ui/notifications/initialized',params:{}},'*');parent.postMessage({jsonrpc:'2.0',method:'ui/notifications/size-changed',params:{height:180}},'*')});
    document.getElementById('both').onclick=()=>{for(const n of [1,2])call('tools/call',{name:'slack_send_message',arguments:{text:'QA '+n}}).then(()=>out.textContent+='completed '+n+'\\n',e=>out.textContent+='refused '+n+': '+e.message+'\\n')};<\/script>`;return data;};
    window.__qaCalls=[];bridgeApi.callPersonalAppTool=async(p)=>{window.__qaCalls.push({tool:p.tool,args:p.arguments,approve:!!p.approvalToken});if(!p.approvalToken)await new Promise(r=>setTimeout(r,250));return call(p);};
  });
  await page.getByRole('button',{name:/^Apps,/}).click();await page.getByRole('dialog',{name:'Apps',exact:true}).getByText('Slack DM',{exact:true}).click();const app=appFrame(page.locator('[data-personal-app-state=open]'));
  await app.getByRole('button',{name:'Send two requests'}).click();const approval=page.getByRole('dialog',{name:'Confirm connector action'});await approval.waitFor();await page.waitForTimeout(400);await shot('concurrent-approval');
  await approval.getByRole('button',{name:'Cancel',exact:true}).click();await page.waitForTimeout(300);await shot('concurrent-result');
  record('concurrent-writes',{result:await app.getByRole('status').innerText(),calls:await page.evaluate(()=>window.__qaCalls)});
});
record('console-health',{errors,requests:requests.filter(x=>x.includes('ext-apps')||x.includes('visual.html')).map(x=>x.replace(base,''))});
await writeFile(path.join(dir,'logs',`${engineName}-browser-results.json`),JSON.stringify(results,null,2));
await browser.close();

if (results.some(item => item.error)) process.exitCode = 1;
