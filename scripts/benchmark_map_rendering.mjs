// node scripts/benchmark_map_rendering.mjs BROWSER BASE_REF OUTPUT_DIR [REPEATS] [TOPOLOGY_JSON]
import { createServer } from 'node:http';
import { spawn, execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const [browser, ref, target, repeats = '5', topologyPath] = process.argv.slice(2);
if (!browser || !ref || !target || !Number.isInteger(Number(repeats)) || Number(repeats) < 1) {
    throw new Error('Usage: node scripts/benchmark_map_rendering.mjs BROWSER BASE_REF OUTPUT_DIR [REPEATS]');
}
const repo = fileURLToPath(new URL('../', import.meta.url));
const out = resolve(target);
await mkdir(out, { recursive: true });
const temp = await mkdtemp(join(tmpdir(), 'linkvision-rendering-'));
const baseTree = join(temp, 'baseline');
await mkdir(baseTree);
const baseline = execFileSync('git', ['rev-parse', '--verify', `${ref}^{commit}`], { cwd: repo, encoding: 'utf8' }).trim();
const archive = execFileSync('git', ['archive', baseline, 'static/js/src', 'static/js/cytoscape.min.js'],
    { cwd: repo, maxBuffer: 20 * 1024 * 1024 });
execFileSync('tar', ['-xf', '-', '-C', baseTree], { input: archive });

const fixture = await readFile(new URL('./benchmark_map_rendering_browser.js', import.meta.url), 'utf8');
const imports = `import { CY_STYLE } from './static/js/src/map/styles.js';
import { initModes } from './static/js/src/map/modes.js';
import { initLinkLabels } from './static/js/src/map/linkLabels.js';
import { initDeviceLabels } from './static/js/src/map/deviceLabels.js';
import { initLinkUtilization } from './static/js/src/map/linkUtilization.js';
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
<script>window.benchmarkRepeats=${Number(repeats)};window.benchmarkRepresentative=${Boolean(topologyPath)};</script>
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
try {
    for (const phase of ['baseline','after']) {
        const profile = join(temp, `profile-${phase}`);
        await mkdir(profile);
        const url = `http://127.0.0.1:${port}/${phase}`;
        const firefox = /firefox/i.test(basename(browser));
        const args = firefox ? ['--wait-for-browser', '-headless', '-no-remote', '-profile', profile, url]
            : ['--headless=new', '--no-first-run', '--disable-background-networking', '--window-size=1280,900', `--user-data-dir=${profile}`, url];
        const result = new Promise((resolve,reject) => {
            resolvePhase = resolve;
            const child = spawn(browser,args,{ windowsHide:true, stdio:['ignore','ignore','pipe'] });
            let stderr = '';
            child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-2000); });
            const timeout = setTimeout(()=> { child.kill(); reject(new Error(`${phase} benchmark timed out`)); }, 240_000);
            child.once('error',reject);
            child.once('exit',code=>{ if(code !== 0) reject(new Error(`${phase} browser exited (${code}): ${stderr}`)); });
            resolvePhase = report => { clearTimeout(timeout); resolve(report); child.kill(); };
        });
        const report = await result;
        await writeFile(join(out, `${phase}.json`), JSON.stringify({ baseline, ...report },null,2));
        if(report.error) throw new Error(report.error);
        console.log(`${phase}: ${report.runs.length} runs in ${report.environment.userAgent}`);
    }
} finally {
    server.close();
}
