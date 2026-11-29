const { chromium, webkit } = await import(process.env.BRIDGE_PLAYWRIGHT_MODULE ?? 'playwright');
import { mkdir, writeFile, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const dir=path.dirname(fileURLToPath(import.meta.url)),base=process.env.BRIDGE_QA_BASE_URL ?? 'http://127.0.0.1:1420';
const engineName=process.argv[2]||'chromium';const browser=await (engineName==='webkit'?webkit:chromium).launch();
const out=[];
const record=(name,data)=>{out.push({name,...data});console.log(JSON.stringify({name,...data}))};
async function scenario(name,fn){const context=await browser.newContext({viewport:{width:1280,height:900},reducedMotion:'reduce'});const page=await context.newPage();page.setDefaultTimeout(10000);const errors=[];page.on('pageerror',e=>errors.push(e.message));try{await fn(page,errors)}catch(e){record(name,{error:e.stack})}finally{await context.close()}}
async function shot(page,name){await mkdir(path.join(dir,'screenshots',engineName),{recursive:true});await page.screenshot({path:path.join(dir,'screenshots',engineName,name+'.png')})}
async function openStore(page){await page.getByRole('button',{name:/^Apps(?:,|$)/}).click();await page.getByRole('dialog',{name:'Apps',exact:true}).getByText('Store',{exact:true}).click();await page.getByRole('heading',{name:'My apps',exact:true}).waitFor()}
await scenario('catalogue-failure',async(page,errors)=>{
  await page.route('**/src/api.ts*',async route=>{const response=await route.fetch();await route.fulfill({response,body:(await response.text())+'\nbridgeApi.listApps=async()=>{throw new Error("QA catalogue temporarily unavailable")};'})});
  await page.goto(base);await openStore(page);await page.waitForTimeout(500);await shot(page,'catalogue-failure');
  record('catalogue-failure',{emptyMessage:await page.getByText('No apps yet. Ask a chat to build one for an MCP server you use, then lock it.',{exact:true}).count(),errorsShown:await page.getByText('QA catalogue temporarily unavailable').count(),retryButtons:await page.getByRole('button',{name:/retry|try again/i}).count(),errors});
});
await scenario('frame-load-failure',async(page,errors)=>{
  await page.route('**/*ext-apps_app-bridge.js*',r=>r.abort('connectionreset'));
  await page.goto(base);await page.getByRole('button',{name:/^Apps(?:,|$)/}).click();await page.getByRole('dialog',{name:'Apps',exact:true}).getByText('Slack DM',{exact:true}).click();
  await page.locator('[data-personal-app-state=open]').waitFor();await page.waitForTimeout(1500);await shot(page,'frame-load-failure');
  record('frame-load-failure',{text:await page.locator('[data-personal-app-state=open]').innerText(),frame:await page.locator('[data-personal-app-state=open] > iframe').evaluate(x=>({srcdocBytes:x.srcdoc.length,height:x.clientHeight})),errors});
});
await scenario('account-widening-ui',async(page)=>{
  await page.goto(base);await page.evaluate(async()=>{const {bridgeApi}=await import('/src/api.ts');bridgeApi.lockPersonalApp=async()=>({kind:'widens',targetChanged:true,addedReads:[],addedWrites:[]})});
  await page.getByText('New chat',{exact:true}).first().click();const card=page.locator('[data-personal-app-state=preview]');await card.scrollIntoViewIfNeeded();await card.getByRole('button',{name:'Lock version',exact:true}).click();
  await card.getByRole('group',{name:'Confirm wider access'}).waitFor();await shot(page,'account-widening-ui');record('account-widening-ui',{confirmation:await card.getByRole('group',{name:'Confirm wider access'}).innerText()});
});
await scenario('chart-keyboard-and-layout',async(page)=>{
  await page.goto(base);await page.getByText('New chat',{exact:true}).first().click();const card=page.locator('[data-visual-state=drawn]');await card.scrollIntoViewIfNeeded();const frame=card.locator(':scope > iframe').contentFrame();await frame.getByRole('img').first().waitFor();
  const svg=frame.getByRole('img').first();const focusable=await svg.locator('[tabindex],a,button').count();const label=await svg.getAttribute('aria-label');
  const snapshot=await frame.locator('article').ariaSnapshot();await writeFile(path.join(dir,'logs',engineName+'-chart-accessibility.txt'),snapshot);
  const hit=svg.locator('rect[fill=transparent]').first();const box=await hit.boundingBox();if(box)await page.mouse.move(box.x+box.width/2,box.y+box.height/2);
  const tooltips=await frame.getByRole('status').allTextContents();await shot(page,'chart-pointer-tooltip');record('chart-keyboard',{focusableMarks:focusable,label,pointerTooltip:tooltips,accessibility:snapshot});
  for(const size of [{width:420,height:480},{width:800,height:600},{width:1280,height:900}]){
    await page.setViewportSize(size);await card.scrollIntoViewIfNeeded();await page.waitForTimeout(100);await shot(page,'visual-'+size.width);
    const dims=await frame.locator('body').evaluate(b=>({clientWidth:b.clientWidth,scrollWidth:b.scrollWidth,height:b.scrollHeight}));record('visual-layout',{viewport:size,...dims});
  }
});
await scenario('visual-forms',async(page,errors)=>{
  const all=JSON.parse(await readFile(path.join(process.env.BRIDGE_QA_SOURCE_ROOT ?? path.resolve(dir,'../..'),'testing/fixtures/visualize/specs.json'),'utf8'));const valid=all.filter(x=>x.valid);
  const picked=[],seen=new Set();for(const x of valid){for(const b of x.spec.blocks||[]){const key=b.family+'/'+b.form;if(!seen.has(key)){seen.add(key);picked.push(x);break}}}
  const forms=[];
  for(const fixture of picked){
    await page.goto(base);
    await page.evaluate(async input=>{
      const React=(await import('/node_modules/.vite/deps/react.js')).default;const client=await import('/node_modules/.vite/deps/react-dom_client.js');const {McpAppFrame}=await import('/src/mcp-apps/McpAppFrame.tsx');
      const root=document.createElement('div');root.id='qa-visual';root.className='fixed inset-0 z-50 overflow-auto bg-background p-6';document.body.append(root);
      const createRoot=client.createRoot||client.default.createRoot;createRoot(root).render(React.createElement(McpAppFrame,{title:input.title,input,theme:'light'}));
    },fixture.spec);
    const frame=page.locator('#qa-visual > iframe').contentFrame();const started=performance.now();await frame.locator('[data-visual-block]').first().waitFor();const ms=performance.now()-started;
    const dims=await frame.locator('body').evaluate(b=>({clientWidth:b.clientWidth,scrollWidth:b.scrollWidth,height:b.scrollHeight}));forms.push({fixture:fixture.name,forms:fixture.spec.blocks.map(b=>b.family+'/'+b.form),renderMs:ms,...dims});
    if(dims.scrollWidth>dims.clientWidth+2)await shot(page,'form-overflow-'+fixture.spec.blocks[0].form);
  }
  record('visual-forms',{forms,errors});
});
await writeFile(path.join(dir,'logs',engineName+'-failures-results.json'),JSON.stringify(out,null,2));await browser.close();

if (out.some(item => item.error)) process.exitCode = 1;
