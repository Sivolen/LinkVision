import assert from 'node:assert/strict'
import {mkdir} from 'node:fs/promises'
await mkdir('artifacts/intelligence',{recursive:true});
import {join,dirname} from 'node:path';
import {pathToFileURL} from 'node:url';
const pw=await import("playwright").catch(()=>import(pathToFileURL(join(dirname(process.execPath),'../node_modules/playwright/index.mjs'))));
for(const type of ['chromium','firefox']){
 const b=await pw[type].launch({executablePath:process.env['NI_'+type.toUpperCase()]||(type==='chromium'?'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe':process.cwd()+'/artifacts/browser-runtime/firefox/firefox.exe')});
 try{
 const p=await b.newPage({viewport:{width:1366,height:768}});
 const url='http://127.0.0.1:'+process.argv[2];
 await p.context().addCookies([{name:'session',value:process.env.TEST_SESSION,url}]);
 await p.route('**/*',r=>!r.request().url().includes('/socket.io/') && r.request().url().startsWith(url+'/')?r.continue():r.abort());
 const errors=[];p.on('pageerror',e=>errors.push(e.message));
 p.setDefaultTimeout(8000);
 await p.goto(url+'/map/4',{waitUntil:'domcontentloaded'});
 await p.waitForTimeout(900);
 const shot=async name=>p.screenshot({path:'artifacts/intelligence/'+type+'-full-'+name+'.png'});
 await shot('initial');
 await p.click('#mapMoreToggle');
 await p.click('#pathOpen');
 p.on('response',r=>{if(r.url().includes('intelligence'))console.log(type,r.status(),r.url())});
 async function verifyLayout(selector){
 const failures=await p.locator(selector).evaluate(root=>{
    const r=root.getBoundingClientRect();
    const problems=[];
    if(r.left<-1||r.top<-1||r.bottom>innerHeight+1||r.right>innerWidth+1) problems.push('viewport');
    if(root.scrollWidth>root.clientWidth+2) problems.push('scroll');
    for(const el of root.querySelectorAll('button,summary,input,select')){
      if(!el.getClientRects().length||el.closest('details:not([open])') && el.tagName!=='SUMMARY')continue;
      if(el.clientWidth+2<el.scrollWidth && el.tagName==='BUTTON') problems.push(el.innerText);
    }
    return problems;
 });
 assert.deepEqual(failures,[],type+' '+selector+' '+JSON.stringify(p.viewportSize()));
}
async function matrix(selector){
 for(const [width,height] of [[1280,720],[1366,768],[1920,1080],[2560,1440],[3840,2160]]){
  for(const zoom of [.8,1,1.25,1.5]){
   await p.setViewportSize({width:Math.round(width/zoom),height:Math.round(height/zoom)});
   await p.waitForTimeout(120);
   await verifyLayout(selector);
  }
 }
 await p.setViewportSize({width:1366,height:768});
}
 for(const theme of ['light','dark']){
 await p.evaluate(v=>document.documentElement.dataset.theme=v,theme);
 await p.click('.lv-path [data-mode=l3]');
 await p.selectOption('.ni [name=device]','3');
 await p.fill('.ni [name=destination]','10.20.30.5');
 await shot('ni-'+theme);
 await p.click('.ni form .pa-primary');
 await p.waitForSelector('.ni-hop summary');
 assert.equal(await p.locator('.ni [name=branch] option').count(),3);
 await p.selectOption('.ni [name=branch]','1');
 assert.match(await p.locator('.ni-hop').allTextContents().then(a=>a.join(' ')),/Spine B/);
 await p.selectOption('.ni [name=branch]','0');
 await p.waitForTimeout(240);
 console.log('TEXT',await p.locator('section.ni').innerText());
 await shot('ni-'+theme+'-ecmp');
 if(theme==='light') await matrix('.lv-path:not(dialog)');
 await p.click('.ni-hop summary');
 await shot('ni-'+theme+'-detail');
 await p.locator('.lv-path button').filter({hasText:'Routing Explorer'}).first().click();
 for(const tab of ['overview','rib','lookup','settings','jobs']){
 await p.click('dialog [data-key='+tab+']');
 await p.waitForTimeout(260);
 if(tab==='rib'){
 await p.waitForSelector('dialog[open] td summary');
 assert.equal(await p.locator('dialog tbody tr').count(),50);
 assert.equal(await p.locator('dialog th button').count(),3);
 assert.ok(!(await p.locator('dialog[open]').innerText()).includes('[object HTML'));
 await p.locator('dialog[open] td summary').first().click();
 await shot('ni-'+theme+'-expand');
 if(theme==='light') await matrix('dialog[open]');

 await p.click('dialog button:text-is("→")');
 await p.waitForTimeout(250);
 assert.equal(await p.locator('dialog tbody tr').count(),41);
 await p.click('dialog button:text-is("←")');
 await p.waitForTimeout(200);
 await p.fill('dialog input[name=prefix]','10.20.30.0/24');
 await p.press('dialog input[name=prefix]','Enter');
 await p.waitForTimeout(280);
 assert.equal(await p.locator('dialog tbody tr').count(),1);
 await p.locator('dialog[open] td summary').first().click();

 }
 await shot('ni-'+theme+tab);
 }
 await p.keyboard.press('Escape');
 await p.fill('.ni [name=destination]','203.0.113.1');
 await p.click('.ni form .pa-primary');
 await p.waitForTimeout(300);
 await shot('ni-'+theme+'-missing-route');
 await p.click('.ni form .pa-primary');
 await p.evaluate(()=>document.querySelector('section.ni form button[type=button]')?.click());
 await p.click('.lv-path [data-mode=physical]');

 await p.click('.lv-path [data-do=close]');
 assert.equal(await p.locator('.ni-hop').count(),0);
 assert.deepEqual(errors,[]);
 console.log('passed',type,theme);
 if(theme==='light'){await p.click('#mapMoreToggle'); await p.click('#pathOpen');}
 }
 } finally{await b.close()}
}
