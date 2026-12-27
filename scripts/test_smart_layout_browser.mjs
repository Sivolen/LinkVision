import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { build } from 'esbuild';

const [browser, output, reference, workerBundle = 'static/js/dist/layout-worker.min.js'] = process.argv.slice(2);
if (!browser || !output) throw new Error('Provide browser executable, results directory and optional anonymized benchmark.');
const out = resolve(output), firefox = /firefox/i.test(basename(browser));
await mkdir(out, { recursive: true });
const template = (await readFile('templates/smart_layout_dialog.html', 'utf8'))
    .replace(/\{\{ url_for\([^\n]*\) \}\}/, '/worker.js').replace(/\{\{ _\('([^']*)'\) \}\}/g, '$1');
const fixture = String.raw`
import { initLayout, cleanup } from './static/js/src/map/layout.js';
import { CY_STYLE } from './static/js/src/map/styles.js';
import { initModes } from './static/js/src/map/modes.js';
import { initLinkLabels } from './static/js/src/map/linkLabels.js';
import { setSnmpEdgeView } from './static/js/src/map/snmpEdgeView.js';
import { initUndoRedo } from './static/js/src/map/undoRedo.js';
import { createPreview } from './static/js/src/map/smartLayout/preview.js';
import { topologyBounds } from './static/js/src/map/smartLayout/snapshot.js';
import { bounds, rectangle } from './static/js/src/map/smartLayout/packing.js';
window.currentMapId = 1; window.currentUserId = 1; window.canEditMap = true;
const node = (id, x, y, extra = {}) => ({ data: { id, name: 'Device ' + id, ...extra }, position: { x, y } });
const cy = cytoscape({ container: document.querySelector('#map'), layout: { name: 'preset', fit: false },
    style: CY_STYLE.filter(rule => rule.selector === 'edge[?manual_route]'), elements: [
    node('1', 140, 180), node('2', 146, 180), node('3', 154, 180), node('4', 360, 190),
    { data: { id: 'link_1', source: '1', target: '2' } }, { data: { id: 'link_2', source: '1', target: '3' } },
    { data: { id: 'link_3', source: '3', target: '4' } },
] });
const { saveState, prepareState } = initUndoRedo(cy);
saveState('initial');
initLayout(cy, prepareState);
initModes(cy);
const dialog = document.querySelector('dialog'), field = name => dialog.querySelector('[data-layout="'+name+'"]');
const picker = document.querySelector('#smartLayoutPicker'), pick = name => picker.querySelector('[data-pick="'+name+'"]');
const position = () => JSON.stringify(cy.nodes().map(node => node.position()));
const open = () => document.querySelector('#smartLayoutOpen').click();
const checks = [];
const engineChecks = {};
const requestLayout = (topology, mode, settings, alternatives) => {
    const worker = new Worker('/worker.js');
    return new Promise((resolve, reject) => {
        worker.addEventListener('message', event => resolve(event.data), { once: true });
        worker.addEventListener('error', event => reject(Error(event.message)), { once: true });
        worker.postMessage({ topology, mode, alternatives, settings });
    }).finally(() => worker.terminate());
};
const errors = [];
let currentCandidates = [];
const observedProgress = [];
const PlatformWorker = window.Worker;
window.Worker = class extends PlatformWorker {
    constructor(...args) {
        super(...args);
        this.addEventListener('error', event => errors.push(event.message || 'Worker load failed: ' + args[0]));
        this.addEventListener('message', ({ data }) => {
            if (Number.isFinite(data.progress)) observedProgress.push(data.progress);
            else if (data.error) errors.push(data.error);
            else currentCandidates = data.candidates || [];
        });
    }
};
window.addEventListener('error', event => errors.push(event.error?.stack || event.message));
window.addEventListener('unhandledrejection', event => errors.push(event.reason?.stack || String(event.reason)));
let writes = 0, rejectWrite = false;
const fetchNative = window.fetch;
window.fetch = (url, opts) => {
    if (url === '/api/devices/positions') {
        writes++;
        if (rejectWrite) return Promise.resolve(new Response('test error', {status: 500}));
        return Promise.resolve(new Response('{}',{headers:{'content-type':'application/json'}}));
    }
    return fetchNative(url, opts);
};
async function until(predicate) {
    const deadline = performance.now() + 18000;
    while (!predicate()) {
        if (errors.length || performance.now() > deadline) throw Error('Timed out: ' + field('status').textContent
            + ' [' + field('summary').innerText + '] ' + errors.join('\n'));
        await new Promise(resolve => setTimeout(resolve, 25));
    }
}
function check(name, passed) {
    if (!passed) throw Error(name);
    checks.push(name);
}
async function image(name, canvas) {
    const blob = await new Promise(resolve => canvas.toBlob(resolve));
    await fetch('/image/' + name, {method: 'POST', body: blob});
}
(async () => {
    try {
        open(); await until(() => dialog.open);
        const old = position();
        field('scope').value = 'selected';
        field('scope').dispatchEvent(new Event('change', { bubbles: true }));
        check('partial layout without selection exposes the picker and disables calculation',
            !field('selection').hidden && field('calculate').disabled);
        field('pick').click();
        check('picker opens the real map in selection mode and prevents dragging nodes',
            !picker.hidden && !dialog.open && window.currentMode === 'select' && cy.autoungrabify() && pick('done').disabled);
        const map = cy.container(), rect = map.getBoundingClientRect();
        function mouse(type, x, y, down) {
            const event = new MouseEvent(type, { bubbles: true, clientX: rect.left + x, clientY: rect.top + y,
                button: 0, buttons: down ? 1 : 0 });
            Object.defineProperty(event, 'which', { value: 1 });
            map.querySelector('canvas').dispatchEvent(event);
        }
        mouse('mousedown', 85, 130, true);
        mouse('mousemove', 200, 230, true);
        mouse('mouseup', 200, 230, false);
        await until(() => !pick('done').disabled);
        check('dragging a selection rectangle selects the expected three devices',
            cy.nodes(':selected').map(node => node.id()).join(',') === '1,2,3');
        pick('done').click();
        await until(() => dialog.open);
        check('confirmed selection returns to the dialog and restores pan and dragging',
            picker.hidden && field('scope').value === 'selected' && !field('calculate').disabled
            && window.currentMode === 'pan' && !cy.autoungrabify());
        field('pick').click();
        cy.nodes(':selected').unselect();
        cy.$id('4').select();
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
        await until(() => dialog.open);
        check('Escape restores the previous selection',
            cy.nodes(':selected').map(node => node.id()).join(',') === '1,2,3');
        const pickApplicable = () => {
            const option = [...field('variants').options].find(item => item.dataset.applicable === 'true');
            if (!option) return false;
            field('variants').value = option.value;
            field('variants').dispatchEvent(new Event('change'));
            return true;
        };
        field('calculate').click();
        await until(() => field('variants').options.length >= 2);
        check('partial layout opens a movable candidate directly',
            field('variants').selectedOptions[0].dataset.applicable === 'true');

        check('worker reports monotonic calculation progress before presenting the candidate',
            observedProgress.length > 1 && observedProgress.every((progress, i) => !i || progress >= observedProgress[i - 1]));
        check('worker preview does not edit the graph or save', position() === old && writes === 0);
        check('an applicable candidate is available', pickApplicable());
        await new Promise(requestAnimationFrame);
        await image('selected-preview', field('canvas'));
        field('before').checked = true; field('before').dispatchEvent(new Event('change'));
        check('original comparison prevents applying a hidden result', field('metrics').children.length >= 7 && field('apply').disabled);
        field('before').checked = false; field('before').dispatchEvent(new Event('change'));
        field('quality').open = true;
        field('diagnostics').open = true;
        await until(() => field('segments').children.length > 1);
        check('segment diagnostics are present', field('segments').textContent.includes('Worker'));
        if (field('apply').disabled) throw Error('No applicable variant: ' + field('summary').innerText);
        cy.$id('4').position({ x: 370, y: 190 });
        field('apply').click();
        await until(() => field('status').textContent === dialog.dataset.stale);
        check('stale layout is rejected', writes === 0 && dialog.open);
        const before = position();
        field('calculate').click(); await until(pickApplicable);
        rejectWrite = true; field('apply').click();
        await until(() => field('status').textContent === dialog.dataset.failed);
        check('failed save preserves coordinates', before === position() && dialog.open);
        const candidate = currentCandidates[Number(field('variants').value)];
        rejectWrite = false; field('apply').click();
        await until(() => !dialog.open);
        const after = position();
        await until(() => cy.nodes(':selected').length === 0);
        check('closing the accepted partial layout clears its temporary selection', !cy.nodes(':selected').length);
        check('confirmed result applies in one batch request', after !== before && writes === 2);
        check('applied model coordinates match advertised preview positions',
            Object.entries(candidate.positions).every(([id, point]) => {
                const actual = cy.$id(id).position();
                return point.x === actual.x && point.y === actual.y;
            }));
        check('partial layout kept the fourth device in place', cy.$id('4').position('x') === 370 && !('4' in candidate.positions));
        await window.undo(); check('one undo restores the input', position() === before);
        await window.redo(); check('redo restores the result', position() === after);
        open(); await until(() => dialog.open);
        field('calculate').click(); field('cancel-job').click();
        check('calculation cancellation releases the worker', field('status').textContent === dialog.dataset.cancelled && field('apply').disabled);
        field('close').click();
        check('closing preview leaves the map intact', position() === after);
        open(); await until(() => dialog.open);
        window.canEditMap = false;
        window.dispatchEvent(new CustomEvent('linkvision:edit-permission-changed'));
        check('permission loss closes the dialog', !dialog.open && position() === after);
        window.canEditMap = true;
        open(); await until(() => dialog.open);
        field('calculate').click();
        window.currentMapId = 2;
        cleanup();
        check('map switch terminates preview without another write', !dialog.open && writes === 4);
        window.currentMapId = 1;
        initLayout(cy, prepareState);
        open();
        await until(() => dialog.open);
        field('scope').value = 'map';
        field('mode').value = 'incremental';
        field('mode').dispatchEvent(new Event('change'));
        field('calculate').click();
        await until(() => field('status').textContent === dialog.dataset.noIncrementalTargets);
        check('incremental with no targets explains the no-op and disables apply', field('apply').disabled && writes === 4);
        const placed = JSON.stringify(cy.nodes().filter(node => node.id() !== '4').map(node => node.position()));
        cy.$id('4').data('unplaced', true);
        field('calculate').click();
        await until(() => !field('apply').disabled);
        field('apply').click();
        await until(() => !dialog.open);
        check('incremental applies only the pending device', writes === 5 && cy.$id('4').data('unplaced') === false
            && JSON.stringify(cy.nodes().filter(node => node.id() !== '4').map(node => node.position())) === placed);
        await window.undo();
        check('undo restores the pending placement flag', cy.$id('4').data('unplaced') === true);
        await window.redo();
        check('redo clears the pending placement flag', cy.$id('4').data('unplaced') === false);
        open();
        await until(() => dialog.open);
        field('mode').value = 'full';
        field('orthogonal').checked = true;
        field('profile').value = 'circle';
        const beforeRouting = position();
        field('calculate').click();
        await until(() => field('variants').options.length > 1);
        field('variants').selectedIndex = 1;
        field('variants').dispatchEvent(new Event('change'));
        check('orthogonal preview reports routes and leaves the map untouched',
            field('status').textContent.includes(dialog.dataset.routingPreview)
            && !field('apply').disabled && position() === beforeRouting && writes === 7);
        const routePlan = currentCandidates[1].routes;
        const plannedRoute = Object.entries(routePlan).find(([, path]) => path.length >= 3);
        field('apply').click();
        await until(() => !dialog.open);
        check('orthogonal layout applies in the same position transaction', writes === 8);
        check('orthogonal test candidate has a route with interior bends', Boolean(plannedRoute));
        {
            const [id, path] = plannedRoute;
            const edge = cy.getElementById(id);
            const rendered = edge.segmentPoints();
            check('applied bends match the preview positions on the rendered edge',
                edge.data('manual_route')?.origin === 'layout'
                && path.slice(1, -1).every((point, index) => Math.hypot(point.x - rendered[index]?.x, point.y - rendered[index]?.y) < 0.001));
            await window.undo();
            check('undo restores the prior route and node positions atomically',
                edge.data('manual_route') == null && position() === beforeRouting && writes === 9);
            await window.redo();
            check('redo restores the automatic route in one transaction', edge.data('manual_route')?.origin === 'layout' && writes === 10);
        }
        cy.nodes().unselect();
        cy.$id('1').position({ x: 0, y: 0 });
        cy.$id('2').position({ x: 300, y: 0 });
        cy.$id('3').position({ x: 150, y: 0 });
        cy.$id('4').position({ x: 400, y: 200 });
        const link = cy.$id('link_1');
        link.data('manual_route', null);
        const stationary = position();
        open();
        await until(() => dialog.open);
        field('mode').value = 'routing';
        field('mode').dispatchEvent(new Event('change', { bubbles: true }));
        field('orthogonal').checked = false;
        field('calculate').click();
        await until(() => field('variants').options.length > 1);
        check('routing only previews a detour without device writes',
            !field('apply').disabled && currentCandidates[1].routes.link_1 && !Object.keys(currentCandidates[1].positions).length);
        field('apply').click();
        await until(() => !dialog.open);
        check('routing only changes link geometry', writes === 11 && link.data('manual_route')?.origin === 'layout' && position() === stationary);
        await window.undo();
        check('undo route only', writes === 12 && !link.data('manual_route') && position() === stationary);
        await window.redo();
        check('redo route only', writes === 13 && link.data('manual_route')?.origin === 'layout' && position() === stationary);
        cleanup();
        const stored = await fetch('/reference');
        if (stored.ok) {
            const bundle = await stored.json(), topology = bundle.topology;
            for (const mode of bundle.renderOnly ? [] : ['hybrid', 'full']) {
                const response = await requestLayout(topology, mode, { profile: 'auto' }, true);
                if (response.error) throw Error(response.error);
                const result = response.candidates.find(candidate => candidate.variant === mode);
                for (const candidate of response.candidates) {
                    if (candidate.variant === 'original') continue;
                    const name = mode === 'full' && candidate.variant !== 'full' ? 'full-' + candidate.variant : candidate.variant;
                    bundle.results[name] = candidate;
                }
                engineChecks[mode] = { positions: result.positions, groupBounds: result.groupBounds, metrics: result.metrics,
                    strategies: result.strategies, diagnostics: result.diagnostics.fallbacks,
                    global: result.diagnostics.global, orientation: result.diagnostics.orientation,
                    variants: response.candidates.map(item => ({ name: item.variant, gain: item.gain,
                        metrics: item.metrics.after, applicable: item.applicable })),
                    preferred: response.candidates[response.preferred].variant, elapsedAllMs: response.elapsedMs,
                    elapsedMs: result.diagnostics.totalMs, applicable: result.applicable };
                if (expectElk) check('ELK executes in the ' + mode + ' browser layout',
                    result.strategies.some(segment => segment.actual === 'ELK Layered')
                    && !result.diagnostics.fallbacks.some(segment => segment.planned === 'ELK Layered'));
            }
            const canvas = document.querySelector('#artwork'), preview = createPreview(canvas);
            const scenes = Object.values(bundle.results).map(result => result && ({ positions: result.positions, groupBounds: result.groupBounds || {} }));
            const area = bounds(scenes.map(result => rectangle(topologyBounds(topology, result))));
            for (const [name, result] of Object.entries(bundle.results)) {
                if (!result || name === 'original') preview.present(topology, null, area);
                else preview.present(topology, { positions: result.positions, groupBounds: result.groupBounds || {}, routes: result.routes }, area);
                await new Promise(requestAnimationFrame); await new Promise(requestAnimationFrame);
                await image(name, canvas);
            }
            if (bundle.example) {
                preview.present(bundle.example.topology, bundle.example.result);
                await new Promise(requestAnimationFrame); await new Promise(requestAnimationFrame);
                await image(bundle.example.name || 'ring', canvas);
            }
            if (bundle.results.hybrid) {
                for (const name of Object.keys(bundle.results).filter(name => name !== 'grid' && name !== 'cose')) {
                    if (!(name in bundle.results)) continue;
                    preview.present(topology, bundle.results[name]);
                    await new Promise(requestAnimationFrame); await new Promise(requestAnimationFrame);
                    await image(name + '-fit', canvas);
                }
                document.documentElement.dataset.theme = 'dark';
                preview.present(topology, bundle.results.hybrid);
                await new Promise(requestAnimationFrame); await new Promise(requestAnimationFrame);
                await image('hybrid-dark', canvas);
            }
            preview.destroy();
        }
        const labelMap = document.createElement('div');
        labelMap.style.cssText = 'position:relative;width:700px;height:340px';
        document.body.append(labelMap);
        const labelGraph = cytoscape({
            container: labelMap, layout: { name: 'preset', fit: false },
            elements: [
                node('pa', 90, 90), node('pb', 530, 90), node('sa', 90, 230), node('sb', 290, 230),
                { data: { id: 'p1', source: 'pa', target: 'pb', srcIface: 'P1', tgtIface: 'P2' } },
                { data: { id: 'p2', source: 'pa', target: 'pb', srcIface: 'P3', tgtIface: 'P4' } },
                { data: { id: 's1', source: 'sa', target: 'sb', srcIface: 'S1', tgtIface: 'S2' } },
            ],
            style: [
                { selector: 'edge', style: { 'curve-style': 'unbundled-bezier', 'control-point-weights': 0.5, 'control-point-distances': 4 } },
                { selector: '#p2', style: { 'control-point-distances': -4 } },
                { selector: '#s1', style: { 'curve-style': 'straight' } },
            ],
        });
        const deviceLabel = document.createElement('div');
        deviceLabel.className = 'lv-dev-label';
        deviceLabel.style.cssText = 'position:absolute;left:174px;top:219px;width:32px;height:22px;transform:none';
        labelMap.append(deviceLabel);
        const orientation = document.createElement('select');
        orientation.id = 'linkLabelOrientation';
        for (const value of ['horizontal', 'line']) orientation.add(new Option(value, value));
        document.body.append(orientation);
        const stopLabels = initLinkLabels(labelGraph);
        try {
            const labels = () => [...labelMap.querySelectorAll('.lv-link-label')];
            await until(() => labels().length > 0);
            const portCards = labels().map(label => label.textContent);
            check('both parallel links retain distinct interface labels', portCards.includes('P1 ↔ P2') && portCards.includes('P3 ↔ P4'));
            const shortLabel = labels().find(label => label.textContent === 'S1 ↔ S2');
            const left = deviceLabel.getBoundingClientRect().left, right = deviceLabel.getBoundingClientRect().right;
            const shortRect = shortLabel?.getBoundingClientRect();
            check('short link label moves along its line to clear a device card',
                shortRect && (shortRect.right <= left + 1 || shortRect.left >= right - 1));

            const trafficCard = deviceLabel.cloneNode();
            trafficCard.style.cssText = 'position:absolute;left:448px;top:184px;width:50px;height:20px;transform:none';
            labelMap.append(trafficCard);
            labelGraph.add([
                node('ta', 355, 175), node('tb', 585, 175),
                { data: { id: 'traffic', source: 'ta', target: 'tb',
                    srcIface: 'GigabitEthernet0/1', tgtIface: 'GigabitEthernet0/2' } },
            ]);
            const monitored = labelGraph.getElementById('traffic');
            monitored.style('curve-style', 'straight');
            setSnmpEdgeView(monitored, { tx_bps: 12500000, rx_bps: 5800000, state: 'up', level: 'normal' });
            labelGraph.emit('snmp:display-changed');
            const trafficLabel = text => labels().find(label => label.firstChild.textContent === text);
            await until(() => trafficLabel('Gi0/1 ↔ Gi0/2'));
            check('dense SNMP labels keep abbreviated interfaces and omit the extra row',
                trafficLabel('Gi0/1 ↔ Gi0/2').querySelector('.lv-link-label__detail').hidden);
            monitored.data('display_name', 'Floor uplink');
            await until(() => trafficLabel('Floor uplink'));
            check('a display name overrides the caption while the original SNMP ports remain available',
                monitored.data('srcIface') === 'GigabitEthernet0/1');
            monitored.data('source_display_name', 'Router');
            await until(() => trafficLabel('Router ↔ Gi0/2'));
            monitored.data('target_display_name', 'Switch');
            await until(() => trafficLabel('Router ↔ Switch'));
            check('each interface has its own display name', monitored.data('tgtIface') === 'GigabitEthernet0/2');
            labelGraph.add([
                node('long-a', 55, 35), node('long-b', 645, 35),
                { data: { id: 'long', source: 'long-a', target: 'long-b', display_name: 'Distribution-switch-uplink-'.repeat(4) } },
            ]);
            await until(() => trafficLabel('Distribution-switch-uplink-'.repeat(4)));
            const longCard = trafficLabel('Distribution-switch-uplink-'.repeat(4));
            check('long captions stay inside the card and retain the full text',
                longCard.scrollWidth <= longCard.clientWidth && longCard.firstChild.scrollWidth > longCard.firstChild.clientWidth
                && getComputedStyle(longCard.firstChild).textOverflow === 'ellipsis');
            labelGraph.remove('#long-a, #long-b');
            trafficCard.remove();
            labelGraph.remove('#ta, #tb');

            orientation.value = 'line';
            orientation.dispatchEvent(new Event('change'));
            labelGraph.add([
                node('d1', 385, 120), node('d2', 635, 300),
                node('d3', 385, 146), node('d4', 635, 326),
                { data: { id: 'diag1', source: 'd1', target: 'd2', srcIface: '10GE1/0/1', tgtIface: '10GE1/0/2' } },
                { data: { id: 'diag2', source: 'd3', target: 'd4', srcIface: '10GE2/0/1', tgtIface: '10GE2/0/2' } },
            ]);
            await until(() => labels().some(label => label.textContent.startsWith('10GE1/0/1')));
            for (const [id, prefix] of [['diag1', '10GE1/0/1'], ['diag2', '10GE2/0/1']]) {
                const mid = labelGraph.getElementById(id).renderedMidpoint();
                const label = labels().find(label => label.textContent.startsWith(prefix));
                const rect = label?.getBoundingClientRect(), mapRect = labelMap.getBoundingClientRect();
                check('rotated label stays centred on ' + id + ' when only its axis-aligned bounds overlap',
                    rect && Math.hypot(rect.left + rect.width / 2 - mapRect.left - mid.x,
                        rect.top + rect.height / 2 - mapRect.top - mid.y) < 0.5
                    && Number(label.style.transform.match(/rotate\(([^)]+)rad\)/)?.[1]) > 0.5);
            }
        } finally {
            orientation.remove();
            stopLabels();
            labelGraph.destroy();
            labelMap.remove();
        }
        const meshNodes = Array.from({ length: 5 }, (_, i) => ({ id: String(i), x: i * 50, y: 80, w: 40, h: 36 }));
        const meshEdges = meshNodes.flatMap((source, i) => meshNodes.slice(i + 1).map(target => ({
            id: source.id + ':' + target.id, source: source.id, target: target.id,
        })));
        const mesh = await requestLayout({ nodes: meshNodes, edges: meshEdges, groups: [] }, 'full', { profile: 'mesh' });
        check('fCoSE executes in the browser worker', mesh.candidates?.[1]?.strategies.some(segment => segment.actual === 'fCoSE'));
        const discovered = Array.from({ length: 10 }, (_, id) => ({ id }));
        const fresh = await requestLayout({ nodes: discovered,
            edges: discovered.slice(1).map(node => ({ source: 0, target: node.id })) }, 'full', {}, true);
        const freshCandidate = fresh.candidates?.[fresh.preferred];
        check('worker accepts a prepared graph with no layers, groups, sizes or coordinates',
            freshCandidate?.applicable && Object.keys(freshCandidate.positions).length === discovered.length
            && !Object.keys(freshCandidate.groupBounds).length && freshCandidate.metrics.after.overlaps === 0);
        await fetch('/report', { method:'POST', body: JSON.stringify({ checks, engineChecks, browser: navigator.userAgent }) });
    } catch (error) {
        await fetch('/report', { method:'POST', body: JSON.stringify({ checks, error: error.stack || String(error), browser: navigator.userAgent }) });
    }
})();
`;
const script = (await build({ stdin: {
    contents: `const expectElk = ${process.argv.length < 6};\n${fixture}`, resolveDir: process.cwd(),
}, write: false, bundle: true })).outputFiles[0].contents;
const resources = new Map([
    ['/', ['text/html; charset=utf-8', `<!doctype html><html lang="ru"><link rel="stylesheet" href="/bootstrap.css"><link rel="stylesheet" href="/style.css">
        <div id="map" style="position:relative;width:900px;height:500px"></div><button id="smartLayoutOpen">Открыть</button>
        ${template}<canvas id="artwork" style="position:absolute;left:0;top:0;width:1220px;height:730px;background:#fff;z-index:-1"></canvas>
        <script src="/cy.js"></script><script src="/test.js"></script></html>`]],
    ['/test.js', ['text/javascript', script]],
    ['/worker.js', ['text/javascript', await readFile(workerBundle)]],
    ['/layout-elk.min.js', ['text/javascript', await readFile('static/js/dist/layout-elk.min.js')]],
    ['/cy.js', ['text/javascript', await readFile('static/js/cytoscape.min.js')]],
    ['/bootstrap.css', ['text/css', await readFile('static/css/bootstrap.min.css')]],
    ['/style.css', ['text/css', await readFile('static/css/style.css')]],
]);
if (reference) resources.set('/reference', ['application/json', await readFile(reference)]);
let complete;
const server = createServer(async (req, res) => {
    if (req.method === 'POST' && req.url === '/report') {
        const buffers = [];
        for await (const chunk of req) buffers.push(chunk);
        res.writeHead(204).end();
        complete(JSON.parse(Buffer.concat(buffers)));
    } else if (req.method === 'POST' && /^\/image\/((original|incremental|previous|recommended|(?:pre|post)-orientation|(?:previous-|full-)?(?:hybrid|full|preserve|crossings|structure|compact|backbone|layered|multiCenter|force|segmented|segmentedAlternate|redundant|redundantRows|redundantAlternate))(-fit)?|grid|cose|hybrid-dark|ring|skeleton|selected-preview)$/.test(req.url)) {
        const buffers = [];
        for await (const chunk of req) buffers.push(chunk);
        await writeFile(join(out, `${basename(req.url)}.png`), Buffer.concat(buffers));
        res.writeHead(204).end();
    } else {
        const resource = resources.get(req.url);
        if (resource) res.writeHead(200, { 'Content-Type': resource[0] }).end(resource[1]);
        else res.writeHead(404).end();
    }
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const profileRoot = resolve(tmpdir());
const profile = await mkdtemp(join(profileRoot, 'linkvision-layout-test-'));
const url = `http://127.0.0.1:${server.address().port}/`;
const args = firefox ? ['--wait-for-browser', '-headless', '-no-remote', '-profile', profile, url]
    : ['--headless=new', '--remote-debugging-port=0', '--no-sandbox', '--no-first-run', '--disable-background-networking', '--window-size=1280,950', `--user-data-dir=${profile}`, url];
const child = spawn(browser, args, { windowsHide: true, stdio: 'ignore' });
let timeout;
try {
    const report = await new Promise((resolve, reject) => {
        complete = resolve;
        timeout = setTimeout(() => reject(new Error('Browser test timed out')), 90000);
        child.once('error', reject);
        child.once('exit', code => { if (code) reject(new Error(`Browser exited (${code})`)); });
    });
    await writeFile(join(out, 'browser.json'), JSON.stringify(report, null, 2));
        console.log({ ...report, engineChecks: Object.fromEntries(Object.entries(report.engineChecks || {}).map(([mode, result]) => [
            mode, { segments: result.strategies.length, fallbacks: result.diagnostics.length, elapsedMs: Math.round(result.elapsedMs) }
        ])) });
    if (report.error) process.exitCode = 1;
} finally {
    clearTimeout(timeout);
    if (!firefox) {
        try {
            const [port, endpoint] = (await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).trim().split(/\r?\n/);
            const socket = new WebSocket(`ws://127.0.0.1:${port}${endpoint}`);
            await new Promise(resolve => { socket.addEventListener('open', resolve, { once: true }); socket.addEventListener('error', resolve, { once: true }); });
            if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ id: 1, method: 'Browser.close' }));
            socket.close();
        } catch { /* The browser may already have closed. */ }
    }
    child.kill();
    server.close();
    if (resolve(profile, '..') === profileRoot && basename(profile).startsWith('linkvision-layout-test-')) {
        await rm(profile, { recursive: true, force: true, maxRetries: 2 }).catch(() => {});
    }
}
