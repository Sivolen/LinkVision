// node scripts/benchmark_map_alignment.mjs BROWSER BASE_REF OUTPUT_DIR [quick]
import { createServer } from 'node:http';
import { spawn, execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const [browser, ref, destination, quick] = process.argv.slice(2);
if (!browser || !ref || !destination) throw new Error('Expected BROWSER BASE_REF OUTPUT_DIR [quick]');
const repo = fileURLToPath(new URL('../', import.meta.url));
const out = resolve(destination);
const work = await mkdtemp(join(tmpdir(), 'lv-align-'));
const baseTree = join(work, 'baseline');
await mkdir(baseTree);
await mkdir(out, { recursive: true });
const baseline = execFileSync('git', ['rev-parse', '--verify', `${ref}^{commit}`], { cwd: repo, encoding: 'utf8' }).trim();
execFileSync('tar', ['-xf', '-', '-C', baseTree], {
    input: execFileSync('git', ['archive', baseline, 'static/js/src', 'static/js/cytoscape.min.js', 'static/css/style.css'],
        { cwd: repo, maxBuffer: 20 * 1024 * 1024 }),
});
const source = await readFile(new URL('./benchmark_map_alignment_browser.js', import.meta.url), 'utf8');
const imports = ['styles:CY_STYLE', 'interactions:initInteractions,flushPendingDragSaves', 'undoRedo:initUndoRedo',
    'deviceLabels:initDeviceLabels', 'linkLabels:initLinkLabels', 'moduleRegistry:cleanupAll',
    'linkUtilization:initLinkUtilization', 'modes:initModes,setMode']
    .map(entry => {
        const [module, names] = entry.split(':');
        return `import {${names}} from './static/js/src/map/${module}.js';`;
    }).join('\n');
const resources = new Map();
for (const [phase, root] of [['baseline', baseTree], ['after', repo]]) {
    const instrumentation = {
        name: 'alignment-timings',
        setup(build) {
            build.onLoad({ filter: /[\\/]alignment[\\/](geometry|overlay)\.js$/ }, async ({ path }) => {
                let contents = (await readFile(path, 'utf8')).replaceAll('\r\n', '\n');
                const timed = (signature, name) => {
                    if (!contents.includes(signature)) throw new Error(`Missing benchmark hook: ${signature}`);
                    // This wrapper exists only in the benchmark build.
                    contents = contents.replace(signature, signature + ' const started = performance.now(); try {');
                    const start = contents.indexOf(signature);
                    const end = contents.indexOf('\n}', start);
                    const record = ` } finally { window.alignmentTimings?.${name}.push(performance.now() - started); }\n}`;
                    contents = contents.slice(0, end) + record + contents.slice(end + 2);
                };
                if (basename(path) === 'geometry.js') {
                    timed('export function solveAlignment({ box, targets, zoom, settings, locks, bypass, grid, limits }) {', 'solve');
                    timed('export function indexAlignmentBoxes(boxes, step) {', 'index');
                    contents = contents.replace('return area => {', 'return area => { const started = performance.now(); try {');
                    contents = contents.replace('return found;\n    };', 'return found; } finally { window.alignmentTimings?.search.push(performance.now() - started); }\n    };');
                } else {
                    contents = contents.replace('function render() {', 'function render() { const started = performance.now(); try {');
                    contents = contents.replace('    }\n    return {', '    } finally { window.alignmentTimings?.overlay.push(performance.now() - started); } }\n    return {');
                }
                return { contents };
            });
        },
    };
    const result = await build({
        stdin: { contents: `${imports}\n${source}`, resolveDir: root },
        bundle: true, write: false, plugins: phase === 'after' ? [instrumentation] : [],
    });
    resources.set(`/${phase}.js`, ['text/javascript', result.outputFiles[0].contents]);
    resources.set(`/${phase}-cy.js`, ['text/javascript', await readFile(join(root, 'static/js/cytoscape.min.js'))]);
    resources.set(`/${phase}.css`, ['text/css', await readFile(join(root, 'static/css/style.css'))]);
}
resources.set('/bootstrap.css', ['text/css', await readFile(join(repo, 'static/css/bootstrap.min.css'))]);
resources.set('/device.svg', ['image/svg+xml', '<svg xmlns="http://www.w3.org/2000/svg" width="36" height="36"><rect width="36" height="36" rx="5" fill="#477aa9"/><path d="M7 12h22m-22 6h22m-22 6h22" stroke="white" stroke-width="2"/></svg>']);
const html = phase => `<!doctype html><html lang="en" data-theme="light"><meta charset="utf-8">
<link rel="stylesheet" href="/bootstrap.css"><link rel="stylesheet" href="/${phase}.css">
<style>body{margin:0;background:var(--bg-primary)}#cy{width:1100px;height:680px;background-image:radial-gradient(var(--border-color) 1px,transparent 1px);background-size:25px 25px}</style>
<button id="linkUtilizationToggle" hidden></button><span id="linkUtilizationStatus" hidden></span>
<select id="linkUtilizationLabels" hidden><option value="traffic">Traffic</option></select>
<div id="mapAlignmentPanel" hidden><input type="checkbox" data-alignment-setting="magnet"></div>
<div id="cy"></div><pre id="result" hidden></pre>
<script>window.phase="${phase}"; window.quick=${Boolean(quick)};</script>
<script src="/${phase}-cy.js"></script><script src="/${phase}.js"></script></html>`;
const firefox = /firefox/i.test(basename(browser));
let done, debugEndpoint;

async function screenshot(port, name) {
    const tabs = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
    const { webSocketDebuggerUrl } = tabs.find(tab => /\/after$/.test(tab.url));
    const ws = new WebSocket(webSocketDebuggerUrl);
    try {
        const png = await new Promise((resolve, reject) => {
            ws.addEventListener('open', () => ws.send(JSON.stringify({ id: 1, method: 'Page.captureScreenshot' })));
            ws.addEventListener('error', reject);
            ws.addEventListener('message', event => {
                const reply = JSON.parse(event.data);
                if (reply.id === 1) reply.error ? reject(new Error(reply.error.message)) : resolve(reply.result.data);
            });
        });
        await writeFile(join(out, `alignment-${name}.png`), Buffer.from(png, 'base64'));
    } finally { ws.close(); }
}

const server = createServer(async (req, res) => {
    try {
        const path = new URL(req.url, 'http://127.0.0.1').pathname;
        if (path === '/report') {
            let body = '';
            for await (const chunk of req) body += chunk;
            res.writeHead(204).end();
            done(JSON.parse(body));
        } else if (['/screenshot/light', '/screenshot/dark'].includes(path)) {
            if (debugEndpoint) await screenshot(await debugEndpoint(), basename(path));
            res.writeHead(204).end();
        } else if (path.startsWith('/api/')) {
            for await (const _ of req) { /* Consume mocked writes. */ }
            res.writeHead(200, { 'Content-Type': 'application/json' }).end('{}');
        } else if (['/baseline', '/after'].includes(path)) {
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(html(path.slice(1)));
        } else if (resources.has(path)) {
            const [type, body] = resources.get(path);
            res.writeHead(200, { 'Content-Type': type }).end(body);
        } else res.writeHead(404).end();
    } catch (error) {
        console.error(error);
        res.writeHead(500).end();
    }
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
try {
    for (const phase of quick ? ['after'] : ['baseline', 'after']) {
        const profile = join(work, `profile-${phase}`);
        await mkdir(profile);
        const url = `http://127.0.0.1:${server.address().port}/${phase}`;
        const args = firefox ? ['--wait-for-browser', '-headless', '-no-remote', '-profile', profile, url]
            : ['--headless=new', '--no-first-run', '--disable-background-networking', '--window-size=1280,900',
                '--remote-debugging-port=0', `--user-data-dir=${profile}`, url];
        debugEndpoint = firefox ? undefined : async () => Number((await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).split('\n')[0]);
        const child = spawn(browser, args, { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
        let stderr = '';
        child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-2000); });
        let timeout;
        try {
            const report = await new Promise((resolve, reject) => {
                done = resolve;
                timeout = setTimeout(() => reject(new Error(`${phase} timed out: ${stderr}`)), 240_000);
                child.once('error', reject);
                child.once('exit', code => reject(new Error(`Browser exited (${code}): ${stderr}`)));
            });
            await writeFile(join(out, `${phase}.json`), JSON.stringify({ baseline, ...report }, null, 2));
            if (report.error) throw new Error(report.error);
            console.log(`${phase}: ${report.runs.length} runs, ${report.checks.length} checks. ${report.userAgent}`);
        } finally {
            clearTimeout(timeout);
            child.kill();
        }
    }
} finally {
    server.close();
    if (resolve(work, '..') === resolve(tmpdir()) && basename(work).startsWith('lv-align-')) {
        await rm(work, { recursive: true, force: true, maxRetries: 2 }).catch(() => {});
    }
}
