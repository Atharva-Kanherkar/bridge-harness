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
  record('concurrent-writes-initial',{result:await app.getByRole('status').innerText(),calls:await page.evaluate(()=>window.__qaCalls)});await page.waitForTimeout(30000);console.log('30 s elapsed: waiting for the displaced request to settle');await page.waitForTimeout(32000);await shot('concurrent-after-timeout');record('concurrent-writes-after-62-seconds',{result:await app.getByRole('status').innerText()});
});
await writeFile(path.join(dir,'logs',engineName+'-race-timeout.json'),JSON.stringify(results,null,2));await browser.close();

if (results.some(item => item.error)) process.exitCode = 1;
