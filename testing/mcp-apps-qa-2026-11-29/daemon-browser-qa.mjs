const {chromium} = await import(process.env.BRIDGE_PLAYWRIGHT_MODULE ?? 'playwright');
import {readFile,writeFile} from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
const dir=path.dirname(fileURLToPath(import.meta.url));
const token=(await readFile('/tmp/bmqa1129/daemon.token','utf8')).trim();
const browser=await chromium.launch();const context=await browser.newContext({viewport:{width:1440,height:1000},reducedMotion:'reduce'});
await context.addInitScript(({token})=>{localStorage.setItem('bridge.agent-onboarding.v1','complete');sessionStorage.setItem('bridge.webDaemon',JSON.stringify({url:'ws://127.0.0.1:4398',token}))},{token});
const page=await context.newPage();page.setDefaultTimeout(15000);const errors=[],rpc=[];const starts=new Map();
page.on('pageerror',e=>errors.push(e.message));page.on('websocket',socket=>{socket.on('framesent',e=>{try{const m=JSON.parse(e.payload);if(m.method&&m.method!=='protocol/handshake')starts.set(socket.url()+':'+m.id,{method:m.method,at:performance.now()})}catch{}});socket.on('framereceived',e=>{try{const m=JSON.parse(e.payload),key=socket.url()+':'+m.id;const s=starts.get(key);if(s){starts.delete(key);rpc.push({method:s.method,ms:performance.now()-s.at,error:m.error?.message})}}catch{}})});
const out=[];const record=(name,data)=>{out.push({name,...data});console.log(JSON.stringify({name,...data}))};
try{
 await page.goto('http://127.0.0.1:1420');await page.getByRole('button',{name:/^Apps(?:,|$)/}).waitFor();await page.getByRole('button',{name:/^Apps(?:,|$)/}).click();
 await page.getByRole('dialog',{name:'Apps',exact:true}).getByText('Store',{exact:true}).click();await page.locator('[data-personal-app=qa-bench-0]').waitFor();
 record('real-daemon-catalogue',{personalCards:await page.locator('[data-personal-app]').count()});
 const row=page.locator('[data-personal-app=qa-bench-0]');await row.scrollIntoViewIfNeeded();await row.getByRole('button',{name:'Pin QA app 0',exact:true}).click();await row.getByRole('button',{name:'Unpin QA app 0',exact:true}).waitFor();
 await row.getByRole('button',{name:'Turn QA app 0 off',exact:true}).click();await row.getByRole('button',{name:'Turn QA app 0 on',exact:true}).waitFor();await page.reload();
 await page.getByRole('button',{name:/^Apps(?:,|$)/}).click();await page.getByRole('dialog',{name:'Apps',exact:true}).getByText('Store',{exact:true}).click();await row.getByRole('button',{name:'Turn QA app 0 on',exact:true}).waitFor();
 record('real-daemon-toggle-persistence',{offSurvivesReload:true});await row.getByRole('button',{name:'Turn QA app 0 on',exact:true}).click();await row.getByRole('button',{name:'Open QA app 0',exact:true}).click();
 const surface=page.locator('[data-personal-app-surface=qa-bench-0]');await surface.getByRole('status').waitFor();await page.waitForTimeout(250);
 await page.screenshot({path:path.join(dir,'screenshots/chromium/real-daemon-connection-refused.png')});record('real-daemon-connection-error',{text:await surface.innerText(),buttons:await surface.getByRole('button').allTextContents()});
 record('rpc-summary',{calls:rpc.filter(r=>r.method.startsWith('apps/')),errors});
}catch(e){await page.screenshot({path:path.join(dir,'screenshots/chromium/daemon-attach-error.png')});record('test-error',{error:e.stack,text:await page.locator('body').innerText(),rpc,errors});}finally{await writeFile(path.join(dir,'logs','daemon-browser-results.json'),JSON.stringify(out,null,2));await browser.close();}

if (out.some(item => item.error)) process.exitCode = 1;
