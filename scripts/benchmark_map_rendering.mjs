// node scripts/benchmark_map_rendering.mjs BROWSER BASE_REF OUTPUT_DIR [REPEATS] [TOPOLOGY_JSON]
import { createServer } from 'node:http';
import { spawn, execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const [browser, ref, target, repeats = '5', topologyPath] = process.argv.slice(2);
if (!browser || !ref || !target || !Number.isInteger(Number(repeats)) || Number(repeats) < 1) {
    throw new Error('Usage: node scripts/benchmark_map_rendering.mjs BROWSER BASE_REF OUTPUT_DIR [REPEATS]');
}
const repo = fileURLToPath(new URL('../', import.meta.url));
const out = resolve(target);
await mkdir(out, { recursive: true });
const temp = await mkdtemp(join(tmpdir(), 'linkvision-rendering-'));
const baseTree = process.env.LV_BENCH_BASE_DIR ? resolve(process.env.LV_BENCH_BASE_DIR) : join(temp, 'baseline');
if (!process.env.LV_BENCH_BASE_DIR) await mkdir(baseTree);
const baseline = execFileSync('git', ['rev-parse', '--verify', `${ref}^{commit}`], { cwd: repo, encoding: 'utf8' }).trim();
if (!process.env.LV_BENCH_BASE_DIR) {
    const archive = execFileSync('git', ['archive', baseline, 'static/js/src', 'static/js/cytoscape.min.js'],
        { cwd: repo, maxBuffer: 20 * 1024 * 1024 });
    execFileSync('tar', ['-xf', '-', '-C', baseTree], { input: archive });
}

const fixture = await readFile(new URL('./benchmark_map_rendering_browser.js', import.meta.url), 'utf8');
const imports = `import { CY_STYLE } from './static/js/src/map/styles.js';
import { initModes } from './static/js/src/map/modes.js';
import { initLinkLabels } from './static/js/src/map/linkLabels.js';
import { initDeviceLabels } from './static/js/src/map/deviceLabels.js';
import { initLinkUtilization } from './static/js/src/map/linkUtilization.js';
import { initZoomEmphasis } from './static/js/src/map/zoomEmphasis.js';
import { setSnmpEdgeView } from './static/js/src/map/snmpEdgeView.js';
import { renderExportGraph } from './static/js/src/map/exportRenderer.js';
import { exportSize, fullMapScale } from './static/js/src/map/exportGeometry.js';
import { cleanupAll } from './static/js/src/map/moduleRegistry.js';`;
const payload = {};
for (const [phase, root] of [['baseline', baseTree], ['after', repo]]) {
    const result = await build({ stdin: { contents: `${imports}\n${fixture}`, resolveDir: root },
        bundle: true, write: false });
    payload[phase] = result.outputFiles[0].contents;
    payload[`${phase}-cy`] = await readFile(join(root, 'static/js/cytoscape.min.js'));
}

const html = phase => `<!doctype html><html lang="en" data-theme="light"><meta charset="utf-8">
<link rel="stylesheet" href="/bootstrap.css"><link rel="stylesheet" href="/style.css">
<style>body{margin:0}#map{position:relative;width:1100px;height:680px}</style>
<button id="linkUtilizationToggle" hidden></button><span id="linkUtilizationStatus" hidden></span>
<select id="linkUtilizationLabels" hidden><option value="traffic">Traffic</option></select>
<select id="linkLabelOrientation" hidden><option value="horizontal">Horizontal</option><option value="line">Line</option></select>
<div id="map"></div><pre id="result">Running</pre>
<script>window.benchmarkRepeats=${Number(repeats)};window.benchmarkRepresentative=${Boolean(topologyPath)};window.benchmarkCounts=${JSON.stringify((process.env.LV_BENCH_COUNTS || '146,500,600,1000').split(','))};window.benchmarkThemes=${JSON.stringify((process.env.LV_BENCH_THEMES || 'light').split(','))};window.benchmarkModes=${JSON.stringify((process.env.LV_BENCH_MODES || 'all').split(','))};window.benchmarkStress=${Number(process.env.LV_BENCH_STRESS||0)};window.benchmarkImageZoom=${Number(process.env.LV_BENCH_IMAGE_ZOOM||.86)};</script>
<script src="/${phase}-cy.js"></script><script src="/${phase}.js"></script></html>`;
const css = await Promise.all(['bootstrap.min.css','style.css'].map(name => readFile(join(repo, 'static/css', name))));
const resources = new Map([
    ['/bootstrap.css', ['text/css', css[0]]], ['/style.css', ['text/css', css[1]]],
    ...Object.entries(payload).map(([name,value]) => [`/${name}.js`, ['text/javascript',value]]),
    ...['baseline','after'].map(phase => [`/${phase}`, ['text/html; charset=utf-8',html(phase)]]),
]);
if (topologyPath) resources.set('/topology.json', ['application/json', await readFile(resolve(topologyPath))]);

let resolvePhase;
const server = createServer(async (req,res) => {
    const path = new URL(req.url, 'http://127.0.0.1').pathname;
    if (req.method === 'POST' && path === '/report') {
        let body = '';
        for await (const chunk of req) body += chunk;
        try { const report = JSON.parse(body); res.writeHead(204).end(); resolvePhase?.(report); }
        catch { res.writeHead(400).end(); }
    } else if (req.method === 'POST' && /^\/image\/(baseline|after)-(light|dark)-(map|area|high)\.png$/.test(path)) {
        const buffers = [];
        for await(const chunk of req) buffers.push(chunk);
        await writeFile(join(out, basename(path)), Buffer.concat(buffers));
        res.writeHead(204).end();
    } else if (resources.has(path)) {
        const [type,body] = resources.get(path);
        res.writeHead(200, { 'Content-Type': type }).end(body);
    } else res.writeHead(404).end();
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const port = server.address().port;

// Firefox writes its native profiler output on a normal browser shutdown.
async function closeFirefox(endpoint) {
    if (!endpoint) throw new Error('Firefox BiDi endpoint was not reported');
    const socket=new WebSocket(`${endpoint}/session`);
    try {
        await new Promise((resolve,reject)=>{
            const timer=setTimeout(()=>reject(new Error('Firefox BiDi shutdown timed out')),10000);
            const finish=error=>{clearTimeout(timer);error?reject(error):resolve();};
            socket.addEventListener('open',()=>socket.send(JSON.stringify({id:1,method:'session.new',params:{capabilities:{alwaysMatch:{}}}})));
            socket.addEventListener('message',event=>{
                const result=JSON.parse(event.data);
                if (result.id===1 && result.type==='success') socket.send(JSON.stringify({id:2,method:'browser.close',params:{}}));
                else if (result.id===2 && result.type==='success') finish();
                else if (result.type==='error') finish(new Error(result.message));
            });
            socket.addEventListener('close',()=>finish());
            socket.addEventListener('error',()=>finish(new Error('Firefox BiDi connection failed')));
        });
    } finally {socket.close();}
}

try {
    for (const phase of (process.env.LV_BENCH_PHASES || 'baseline,after').split(',')) {
        const profile = join(temp, `profile-${phase}`);
        await mkdir(profile);
        const url = `http://127.0.0.1:${port}/${phase}`;
        const firefox = /firefox/i.test(basename(browser));
        if (!firefox && process.env.LV_BENCH_CAPTURE === '1') {
            const { chromium } = await import(pathToFileURL(join(dirname(process.execPath), '../node_modules/playwright/index.mjs')));
            const instance = await chromium.launch({ executablePath: browser, headless: true });
            const context = await instance.newContext({viewport:{width:1280,height:900},deviceScaleFactor:Number(process.env.LV_BENCH_DPR||1)});
            const page = await context.newPage();
            const devtools = await context.newCDPSession(page);
            const frames=[];
            try {
                await page.exposeFunction('captureViewport', async name => {
                    if (/^[a-z0-9-]+$/.test(name)) await page.locator('#map').screenshot({path:join(out,`${phase}-${name}-viewport.png`)});
                });
                if (Number(process.env.LV_BENCH_STRESS||0)) {
                    const browserSession=await instance.newBrowserCDPSession();
                    await page.exposeFunction('captureMemory',async()=>{
                        await devtools.send('HeapProfiler.collectGarbage');
                        const heap=await devtools.send('Runtime.getHeapUsage');
                        const dom=await devtools.send('Memory.getDOMCounters');
                        const {processInfo}=await browserSession.send('SystemInfo.getProcessInfo');
                        let workingSetKb=null;
                        try {
                            const pids=new Set(processInfo.map(p=>String(p.id)));
                            const rows=execFileSync('tasklist',['/FO','CSV','/NH'],{encoding:'utf8'}).split(/\r?\n/);
                            workingSetKb=rows.map(row=>row.split('\",\"')).filter(row=>pids.has(row[1])).reduce((total,row)=>total+Number(row.at(-1).replace(/\D/g,'')),0);
                        } catch { /* Heap and DOM counters remain available. */ }
                        return {heap,dom,workingSetKb,processes:processInfo.length};
                    });
                }
                if (process.env.LV_BENCH_VIDEO === '1') {
                    devtools.on('Page.screencastFrame', frame=>{
                        frames.push({data:frame.data,time:frame.metadata.timestamp});
                        devtools.send('Page.screencastFrameAck',{sessionId:frame.sessionId}).catch(()=>{});
                    });
                    await page.exposeFunction('recordViewport', async start=>{
                        if (start) await devtools.send('Page.startScreencast',{format:'png',everyNthFrame:1});
                        else await devtools.send('Page.stopScreencast');
                    });
                }
                await devtools.send('Profiler.enable');
                await devtools.send('Profiler.start');
                const reportPromise = new Promise((resolve,reject) => {
                    const timer=setTimeout(()=>reject(new Error(`${phase} profile timed out`)),900_000);
                    resolvePhase=report=>{clearTimeout(timer);resolve(report);};
                });
                await page.goto(url);
                const report = await reportPromise;
                await writeFile(join(out,`${phase}.json`),JSON.stringify({baseline,baselineSource:process.env.LV_BENCH_BASE_DIR || baseline,...report},null,2));
                const {profile:cpuProfile}=await devtools.send('Profiler.stop');
                await writeFile(join(out,`${phase}.cpuprofile`),JSON.stringify(cpuProfile));
                if (frames.length) {
                    const encoder=await context.newPage();
                    const video=await encoder.evaluate(async frames=>{
                        const canvas=document.createElement('canvas');
                        const image=new Image();
                        image.src='data:image/png;base64,'+frames[0].data;await image.decode();
                        canvas.width=image.naturalWidth;canvas.height=image.naturalHeight;
                        document.body.append(canvas);
                        const ctx=canvas.getContext('2d');
                        const stream=canvas.captureStream(30);
                        const recorder=new MediaRecorder(stream,{mimeType:'video/webm;codecs=vp8'});
                        const chunks=[];
                        recorder.ondataavailable=e=>chunks.push(e.data);
                        const done=new Promise(resolve=>{recorder.onstop=()=>resolve(new Blob(chunks,{type:'video/webm'}));});
                        recorder.start();
                        for (let i=0;i<frames.length;i++) {
                            image.src='data:image/png;base64,'+frames[i].data;await image.decode();
                            ctx.drawImage(image,0,0);
                            const delay=(frames[i+1]?.time-frames[i].time)*1000;
                            await new Promise(resolve=>setTimeout(resolve,Math.max(33,Math.min(250,delay||33))));
                        }
                        recorder.stop();stream.getTracks().forEach(track=>track.stop());
                        const blob=await done;
                        return new Promise(resolve=>{const reader=new FileReader();reader.onload=()=>resolve(reader.result.split(',')[1]);reader.readAsDataURL(blob);});
                    },frames);
                    await writeFile(join(out,`${phase}-zoom.webm`),Buffer.from(video,'base64'));
                    await encoder.close();
                }
                if (report.error) throw new Error(report.error);
                console.log(`${phase}: ${report.runs.length} profiled runs`);
            } finally {
                await context.close();
                await instance.close();
            }
            continue;
        }
        const firefoxProfile=firefox && process.env.LV_BENCH_FIREFOX_PROFILE==='1';
        const args = firefox ? ['--wait-for-browser', '-headless', '-no-remote', '-profile', profile,
            ...(firefoxProfile ? ['--remote-debugging-port','0'] : []),url]
            : ['--headless=new', '--no-first-run', '--disable-background-networking', '--window-size=1280,900', `--user-data-dir=${profile}`, url];
        const result = new Promise((resolve,reject) => {
            resolvePhase = resolve;
            const child = spawn(browser,args,{ windowsHide:true, stdio:['ignore','ignore','pipe'],
                env:firefoxProfile ? {...process.env,MOZ_PROFILER_STARTUP:'1',MOZ_PROFILER_STARTUP_ENTRIES:'5000000',
                    MOZ_PROFILER_STARTUP_INTERVAL:'2',MOZ_PROFILER_STARTUP_FEATURES:'js,stackwalk,cpu',
                    MOZ_PROFILER_SHUTDOWN:join(out,`${phase}.firefox-profile.json`)} : process.env });
            let stderr = '', endpoint;
            child.stderr.on('data', chunk => {
                stderr = (stderr + chunk).slice(-2000);
                endpoint ||= stderr.match(/WebDriver BiDi listening on (ws:\/\/[^\s]+)/)?.[1];
            });
            const timeout = setTimeout(()=> { child.kill(); reject(new Error(`${phase} benchmark timed out`)); }, 900_000);
            child.once('error',reject);
            child.once('exit',code=>{ if(code !== 0) reject(new Error(`${phase} browser exited (${code}): ${stderr}`)); });
            resolvePhase = async report => {
                clearTimeout(timeout);
                if(firefoxProfile){
                    try {
                        const exited=new Promise(resolve=>child.once('exit',resolve));
                        await closeFirefox(endpoint);
                        await Promise.race([exited,new Promise((_,reject)=>setTimeout(()=>reject(new Error('Firefox shutdown timed out')),15000))]);
                    } catch(error){console.warn(error.message);child.kill();}
                } else child.kill();
                resolve(report);
            };
        });
        const report = await result;
        await writeFile(join(out, `${phase}.json`), JSON.stringify({ baseline, baselineSource:process.env.LV_BENCH_BASE_DIR || baseline, ...report },null,2));
        if(report.error) throw new Error(report.error);
        console.log(`${phase}: ${report.runs.length} runs in ${report.environment.userAgent}`);
    }
} finally {
    server.close();
}
