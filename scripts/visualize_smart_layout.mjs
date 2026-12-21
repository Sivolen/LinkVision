import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { build } from 'esbuild';

const [browser, output, input, baseline] = process.argv.slice(2);
if (!browser || !output || !input) {
    throw new Error('Usage: node scripts/visualize_smart_layout.mjs EDGE OUT COMPARISON_JSON [BASELINE_JSON]');
}
const dataset = JSON.parse(await readFile(input, 'utf8'));
const topology = dataset.topology || dataset;
const original = { positions: {} };
const scenes = Object.fromEntries(Object.entries({ ...(dataset.initial !== false && { original }), ...dataset.results }).map(([name, value]) => [name, value || original]));
if (baseline) {
    const data = JSON.parse(await readFile(baseline, 'utf8'));
    for (const [mode, result] of Object.entries(data.engineChecks || data.results || {})) {
        if (result?.positions) scenes['previous-' + mode] = result;
    }
}
const degrees = new Map();
for (const { source, target } of topology.edges) {
    for (const id of new Set([source, target])) degrees.set(String(id), (degrees.get(String(id)) || 0) + 1);
}
const focusNode = topology.nodes.filter(item => !item.shape && item.visible !== false).reduce((best, item) =>
    best && (degrees.get(String(best.id)) || 0) >= (degrees.get(String(item.id)) || 0) ? best : item, null);
await mkdir(output, { recursive: true });
const iconAssets = new Map();
for (const item of topology.nodes) {
    const path = item.icon;
    if (typeof path !== 'string' || !/^\/?static\/images\/[a-z0-9._-]+\.(png|svg)$/i.test(path)) continue;
    const url = '/' + path.replace(/^\//, '');
    if (iconAssets.has(url)) continue;
    const data = await readFile(url.slice(1)).catch(() => null);
    if (data) iconAssets.set(url, [url.endsWith('.svg') ? 'image/svg+xml' : 'image/png', data]);
}

const source = String.raw`
import cytoscape from 'cytoscape';
import { CY_STYLE } from './static/js/src/map/styles.js';
import { initDeviceLabels } from './static/js/src/map/deviceLabels.js';
import { initLinkLabels } from './static/js/src/map/linkLabels.js';
import { relativeControl } from './static/js/src/map/linkGeometry.js';

const { topology, scenes, focus, example, bundledIcons } = await fetch('/dataset').then(response => response.json());
// The anonymized fixture omits artwork; use the same representative icon in every scene.
const icon = 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="54" height="54"><rect width="54" height="54" rx="8" fill="#26465e"/><path stroke="#eef5fb" stroke-width="3" d="M12 17h30m-30 20h30M21 11l-9 6 9 6m12 8 9 6-9 6"/></svg>');
const routeFor = (edge, scene) => {
    const route = scene.routes?.[edge.id];
    const bends = route?.slice(1, -1);
    const saved = edge.manual_route || edge.manual;
    if (saved && saved.origin !== 'layout') return saved;
    if (bends?.length) return { mode: 'segments', points: bends.map(point => relativeControl(route[0], route.at(-1), point)) };
    return saved || null;
};
function create(scene, graph = topology) {
    const all = [...(graph.groups || []), ...graph.nodes];
    const groups = new Set((graph.groups || []).map(group => String(group.id)));
    const labels = new Map(all.map(item => [String(item.id), item]));
    return cytoscape({
        container: document.querySelector('#diagram'), style: CY_STYLE, layout: { name: 'preset', fit: false },
        elements: [
            ...all.filter(item => item.visible !== false).map(item => {
                const id = String(item.id), parent = item.parent == null ? undefined : String(item.parent);
                const asset = '/' + String(item.icon || '').replace(/^\//, '');
                const marker = groups.has(id) ? { isGroup: true } : item.shape ? { isShape: true }
                    : { iconUrl: bundledIcons.includes(asset) ? asset : icon };
                return { data: { id, parent: labels.get(parent)?.visible === false ? undefined : parent,
                    name: item.name || id, label: item.name || id, width: item.iconW || item.w,
                    height: item.iconH || item.h, color: item.color, ...marker },
                    position: scene.positions?.[id] || item };
            }),
            ...graph.edges.filter(edge => edge.visible !== false && [edge.source, edge.target].every(id => {
                const item = labels.get(String(id));
                return item && item.visible !== false;
            })).map((edge, index) => ({ data: { id: 'edge_' + (edge.id ?? index),
                source: String(edge.source), target: String(edge.target), label: edge.label || 'Gi0/1 ↔ Gi0/2',
                srcIface: edge.srcIface, tgtIface: edge.tgtIface, enabled: edge.enabled !== false,
                color: edge.color, width: edge.width || 2, style: edge.style || 'solid',
                manual_route: routeFor(edge, scene) } })),
        ],
    });
}
let cy, stopLinks;
window.paintDiagram = async (name, view) => {
    stopLinks?.();
    cy?.destroy();
    const scene = name === 'root-plan' ? example.result : scenes[name];
    cy = name === 'root-plan' ? create(scene, example.topology) : create(scene);
    initDeviceLabels(cy);
    stopLinks = initLinkLabels(cy);
    const node = cy.getElementById(String(focus));
    if (view === 'detail' && node.length) {
        const { x, y } = node.position(), zoom = 0.9;
        cy.viewport({ zoom, pan: { x: cy.width() / 2 - x * zoom, y: cy.height() / 2 - y * zoom } });
    } else {
        const box = view === 'equal' ? window.commonBox : cy.elements().boundingBox();
        const fitted = cy.getFitViewport(box, 70);
        const zoom = Math.min(fitted.zoom, 1.5);
        cy.viewport({ zoom, pan: { x: cy.width() / 2 - (box.x1 + box.x2) / 2 * zoom,
            y: cy.height() / 2 - (box.y1 + box.y2) / 2 * zoom } });
    }
    await new Promise(resolve => setTimeout(resolve, 350));
    const frameErrors = cy.nodes('node[?isGroup]').flatMap(group => {
        const predicted = scene.groupBounds?.[group.id()];
        if (!predicted) return [];
        const actual = group.boundingBox({ includeLabels: false, includeOverlays: false, includeUnderlays: false });
        return [{ id: group.id(), empty: !group.children().length, center: Math.hypot((actual.x1 + actual.x2) / 2 - predicted.x,
            (actual.y1 + actual.y2) / 2 - predicted.y), width: Math.abs(actual.w - predicted.w),
        height: Math.abs(actual.h - predicted.h) }];
    });
    const errorSummary = key => ({
        mean: frameErrors.reduce((sum, error) => sum + error[key], 0) / Math.max(1, frameErrors.length),
        max: Math.max(0, ...frameErrors.map(error => error[key])),
    });
    return { zoom: cy.zoom(), devices: cy.nodes('node[!isGroup][!isShape]').length,
        edges: cy.edges().length, groups: cy.nodes('node[?isGroup]').length,
        cards: document.querySelectorAll('.lv-dev-label:not([hidden])').length,
        frameComparison: { count: frameErrors.length, emptyCount: frameErrors.filter(error => error.empty).length, center: errorSummary('center'),
            width: errorSummary('width'), height: errorSummary('height'), errors: frameErrors } };
};
window.commonBox = Object.values(scenes).reduce((box, scene) => {
    const graph = create(scene), current = graph.elements().boundingBox();
    graph.destroy();
    return { x1: Math.min(box.x1, current.x1), y1: Math.min(box.y1, current.y1),
        x2: Math.max(box.x2, current.x2), y2: Math.max(box.y2, current.y2) };
}, { x1: Infinity, y1: Infinity, x2: -Infinity, y2: -Infinity });
window.commonBox.w = window.commonBox.x2 - window.commonBox.x1;
window.commonBox.h = window.commonBox.y2 - window.commonBox.y1;
`;

const assets = new Map([
    ['/', ['text/html', '<!doctype html><html lang="ru"><link rel="stylesheet" href="/bootstrap.css"><link rel="stylesheet" href="/style.css"><div id="diagram" style="position:absolute;inset:0;background:#f8fafc"></div><script type="module" src="/render.js"></script>']],
    ['/bootstrap.css', ['text/css', await readFile('static/css/bootstrap.min.css')]],
    ['/style.css', ['text/css', await readFile('static/css/style.css')]],
    ['/dataset', ['application/json', JSON.stringify({ topology, scenes, focus: focusNode?.id, example: dataset.example, bundledIcons: [...iconAssets.keys()] })]],
    ...iconAssets,
    ['/render.js', ['text/javascript', (await build({ stdin: { contents: source, resolveDir: process.cwd() },
        write: false, bundle: true, format: 'esm' })).outputFiles[0].contents]],
]);
const server = createServer((request, response) => {
    const asset = assets.get(request.url);
    if (!asset) return response.writeHead(404).end();
    response.writeHead(200, { 'Content-Type': asset[0] }).end(asset[1]);
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const url = `http://127.0.0.1:${server.address().port}/`;
const profile = await mkdtemp(join(tmpdir(), 'linkvision-diagram-'));
const child = spawn(browser, ['--headless=new', '--no-sandbox', '--no-first-run', '--disable-background-networking',
    '--remote-debugging-port=0', '--window-size=1440,1000', '--force-device-scale-factor=1', `--user-data-dir=${profile}`, url], { windowsHide: true, stdio: 'ignore' });
let socket;
try {
    const waitFor = async (callback) => {
        for (let attempt = 0; attempt < 160; attempt++) {
            if (child.exitCode != null && child.exitCode !== 0) throw new Error(`Browser exited (${child.exitCode})`);
            const value = await callback();
            if (value) return value;
            await sleep(100);
        }
        throw new Error('Timed out waiting for the diagram browser');
    };
    const port = await waitFor(async () => (await readFile(join(profile, 'DevToolsActivePort'), 'utf8').catch(() => '')).split('\n')[0]);
    const endpoint = await waitFor(async () => {
        const targets = await fetch(`http://127.0.0.1:${port}/json/list`).then(response => response.json()).catch(() => []);
        return targets.find(target => target.url === url)?.webSocketDebuggerUrl;
    });
    socket = new WebSocket(endpoint.replace('localhost', '127.0.0.1'));
    await new Promise((resolve, reject) => {
        socket.addEventListener('open', resolve, { once: true });
        socket.addEventListener('error', reject, { once: true });
    });
    let sequence = 0;
    const pending = new Map();
    socket.addEventListener('message', ({ data }) => {
        const message = JSON.parse(data), request = pending.get(message.id);
        if (!request) return;
        pending.delete(message.id);
        if (message.error) request.reject(new Error(message.error.message));
        else request.resolve(message.result);
    });
    function send(method, params = {}) {
        return new Promise((resolve, reject) => {
            const id = ++sequence;
            pending.set(id, { resolve, reject });
            socket.send(JSON.stringify({ id, method, params }));
        });
    }
    const evaluate = async expression => {
        const reply = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
        if (reply.exceptionDetails) throw new Error(reply.exceptionDetails.exception?.description || 'Browser evaluation failed');
        return reply.result.value;
    };
    await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await waitFor(() => evaluate('Boolean(window.commonBox && window.paintDiagram)'));
    const report = {};
    const names = Object.keys(scenes).filter(name => /^[\w-]+$/.test(name));
    if (dataset.example?.topology && dataset.example?.result) names.push('root-plan');
    for (const name of names) {
        report[name] = {};
        for (const view of name === 'root-plan' ? ['fit'] : ['fit', 'equal', 'detail']) {
            report[name][view] = await evaluate(`paintDiagram(${JSON.stringify(name)}, ${JSON.stringify(view)})`);
            const image = await send('Page.captureScreenshot', { format: 'png' });
            await writeFile(join(output, `${name}-${view}.png`), Buffer.from(image.data, 'base64'));
        }
    }
    await writeFile(join(output, 'render-report.json'), JSON.stringify(report, null, 2));
} finally {
    if (socket?.readyState === WebSocket.OPEN) {
        socket.send(JSON.stringify({ id: 999999999, method: 'Browser.close' }));
        await sleep(200);
    }
    socket?.close();
    child.kill();
    server.close();
    server.closeAllConnections();
    await rm(profile, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
}
