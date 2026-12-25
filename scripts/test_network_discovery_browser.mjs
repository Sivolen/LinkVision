import { spawn } from 'node:child_process';
import { readFile, mkdir, writeFile, mkdtemp, rm } from 'node:fs/promises';
import { resolve, join, basename } from 'node:path';
import { tmpdir } from 'node:os';
const [browser, output, python = '../../.venv/Scripts/python.exe'] = process.argv.slice(2);
if (!browser || !output) throw Error('Provide Chromium browser executable and output directory');
const fixtureArg = process.argv.find(arg => arg.startsWith('--fixture='));
const workerArg = process.argv.find(arg => arg.startsWith('--worker='));
const fixtureInput = fixtureArg ? JSON.parse(await readFile(fixtureArg.slice('--fixture='.length), 'utf8')) : null;
const fixture = fixtureInput && { ...fixtureInput, nodes: fixtureInput.nodes.filter(node => !node.shape) };
const expectedShapes = fixtureInput?.nodes.filter(node => node.shape).length || 0;
const size = fixture?.nodes.length || Number(process.argv[5] || 8), probes = size === 8 ? 9 : size,
    expectedLinks = fixture?.edges.length || (size === 8 ? 7 : size * 2);
const dense = process.argv.includes('--dense-map');
const editorOnly = process.argv.includes('--editor-only');
const applyVariant = process.argv.find(arg => arg.startsWith('--variant='))?.slice('--variant='.length);
if (editorOnly && !fixture) throw Error('Editor-only requires a fixture');
const measurements = {};
const out = resolve(output); await mkdir(out, { recursive: true });
const lab = await mkdtemp(join(out, 'lab-'));
const profile = await mkdtemp(join(tmpdir(), 'linkvision-discovery-test-'));
const server = spawn(python, ['scripts/network_discovery_lab.py', lab, String(size), ...(dense ? ['--dense-map'] : []),
    ...[fixtureArg, workerArg].filter(Boolean)], { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
let serverErrors = ''; server.stderr.on('data', chunk => { serverErrors = (serverErrors + chunk).slice(-20000); });
let child, socket;
const deadline = setTimeout(() => { child?.kill(); server.kill(); socket?.close(); console.error('Browser deadline exceeded'); process.exit(1); }, 300000);
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(fn, timeout = 30000) { const end = Date.now() + timeout; let value; do { try { value = await fn(); if (value) return value; } catch {} await pause(100); } while (Date.now() < end); throw Error('Timed out waiting for condition'); }
const errors = [], checks = [];
try {
    const ready = await until(async () => JSON.parse(await readFile(join(lab, 'ready.json'), 'utf8')));
    child = spawn(browser, ['--headless=new', '--no-sandbox', '--no-first-run', '--disable-background-networking', '--remote-debugging-port=0', '--window-size=1440,1150', '--force-device-scale-factor=1', `--user-data-dir=${profile}`, `http://127.0.0.1:${ready.port}/_lab/login`], { windowsHide: true, stdio: 'ignore' });
    const port = await until(async () => Number((await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).split('\n')[0]));
    const target = await until(async () => (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find(t => t.url.includes('127.0.0.1')));
    await writeFile(join(out, 'target.json'), JSON.stringify(target));
    socket = new WebSocket(target.webSocketDebuggerUrl.replace('localhost', '127.0.0.1'));
    await new Promise((resolve, reject) => { const timer = setTimeout(() => reject(Error('CDP connection timeout')), 10000); socket.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true }); socket.addEventListener('error', () => reject(Error('CDP connection failed')), { once: true }); });
    let next = 0; const pending = new Map();
    socket.addEventListener('message', event => { const data = JSON.parse(event.data); if (data.id) { const p = pending.get(data.id); if (!p) return; pending.delete(data.id); data.error ? p.reject(Error(data.error.message)) : p.resolve(data.result); } else if (data.method === 'Runtime.exceptionThrown') errors.push(data.params.exceptionDetails.text + ': ' + data.params.exceptionDetails.exception?.description); });
    const cdp = (method, params = {}) => new Promise((resolve, reject) => { const id = ++next; setTimeout(() => { if (pending.delete(id)) reject(Error('CDP timeout: ' + method)); }, 15000).unref(); pending.set(id, { resolve, reject }); socket.send(JSON.stringify({ id, method, params })); });
    const evaluate = async expression => { const result = await cdp('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }); if (result.exceptionDetails) throw Error(result.exceptionDetails.exception?.description); return result.result.value; };
    await cdp('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1100, deviceScaleFactor: 1, mobile: false });
    await cdp('Runtime.enable');
    await until(() => evaluate("!!document.querySelector('[data-network-options] input')"));
    if (!await evaluate(`document.querySelector('[data-network-sort]').getAttribute('aria-label') === 'Сортировка'
        && document.querySelector('.discovery-device-table thead').textContent.includes('Основной IP')
        && document.querySelector('#smartLayoutDialog').dataset.sourceMap === 'Карта'
        && fetch('/api/network-discovery/jobs/missing').then(r => r.json()).then(data => data.error.includes('Запуск поиска не найден'))`)) {
        throw Error('Russian discovery labels or public error were not translated');
    }
    checks.push('Russian workflow labels and API errors use the selected locale');
    const observeLayout = `(() => {
        if (window.__uleObserved) return;
        window.__uleObserved = true;
        const NativeWorker = window.Worker;
        window.Worker = class extends NativeWorker {
            postMessage(data, ...rest) {
                if (data.source === 'map' || data.source === 'discovery') {
                    this.addEventListener('message', ({ data: result }) => {
                        if (result.report) {
                            sessionStorage.setItem('ule-test-' + data.source, JSON.stringify(result.report));
                            sessionStorage.setItem('ule-routes-' + data.source,
                                JSON.stringify(result.candidates.map(candidate => Object.keys(candidate.routes || {}).sort())));
                            sessionStorage.setItem('ule-test-positions-' + data.source,
                                JSON.stringify(result.candidates.map(candidate => candidate.positions)));
                        }
                    });
                }
                return super.postMessage(data, ...rest);
            }
        };
    })()`;
    await cdp('Page.addScriptToEvaluateOnNewDocument', { source: observeLayout });
    await evaluate(observeLayout);

    const click = selector => evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);
    const input = (selector, value) => evaluate(`{ const e=document.querySelector(${JSON.stringify(selector)}); e.value=${JSON.stringify(value)}; e.dispatchEvent(new Event('input',{bubbles:true})); }`);
    const image = async name => { await pause(250); const { data } = await cdp('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false }); await writeFile(join(out, name + '.png'), Buffer.from(data, 'base64')); };
    const bothThemes = async name => {
        for (const theme of ['light', 'dark']) {
            await evaluate(`document.documentElement.dataset.theme = '${theme}'`);
            await image(name + '-' + theme);
        }
        await evaluate("document.documentElement.dataset.theme = 'light'");
    };
    let topology;
    if (!editorOnly) {
    await evaluate("bootstrap.Modal.getOrCreateInstance(document.getElementById('snmpBatchModal')).show()");
    await click('[data-network-mode="network"]');
    await until(() => evaluate("document.querySelector('[data-network-profiles]').options.length > 0"));
    if (size === 8) {
        const height = await evaluate("document.querySelector('#snmpBatchModal .modal-content').offsetHeight");
        await evaluate(`(() => {
            const select = document.querySelector('[data-network-profile-mode]');
            select.value = 'temporary';
            select.dispatchEvent(new Event('change'));
        })()`);
        if (!await evaluate(`(() => {
            const v2 = document.querySelector('[data-network-secret="community"]');
            const v3 = document.querySelector('[data-network-profile-username]');
            return !v2.disabled && v3.disabled;
        })()`)) throw Error('v2c shows fields from another SNMP version');
        await evaluate(`(() => {
            const select = document.querySelector('[data-network-profile-version]');
            select.value = '3';
            select.dispatchEvent(new Event('change'));
            document.documentElement.dataset.theme = 'dark';
        })()`);
        if (!await evaluate(`(() => {
            const v2 = document.querySelector('[data-network-secret="community"]');
            const v3 = document.querySelector('[data-network-profile-username]');
            return v2.disabled && !v3.disabled && document.querySelector('#snmpBatchModal .modal-content').offsetHeight === ${height};
        })()`)) throw Error('SNMPv3 fields or fixed modal dimensions are incorrect');
        await image('00-snmpv3-dark');
        await cdp('Emulation.setDeviceMetricsOverride', { width: 420, height: 820, deviceScaleFactor: 1, mobile: false });
        if (!await evaluate(`(() => {
            const panel = document.querySelector('[data-network-body]');
            const start = document.querySelector('[data-network-start]').getBoundingClientRect();
            const toggle = document.querySelector('#mobileMenuToggle');
            return panel.scrollWidth <= panel.clientWidth + 1 && start.bottom <= innerHeight
                && getComputedStyle(toggle).visibility === 'hidden';
        })()`)) throw Error('Discovery overflows the narrow viewport or hides footer actions');
        await image('00-mobile-dark');
        await cdp('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1100, deviceScaleFactor: 1, mobile: false });
        await evaluate(`(() => {
            const select = document.querySelector('[data-network-profile-mode]');
            select.value = 'saved';
            select.dispatchEvent(new Event('change'));
            document.documentElement.dataset.theme = 'light';
        })()`);
        checks.push('v2c and v3 fields are conditional, modal dimensions are stable and narrow layouts keep the footer');
    }
    if (dense) {
        await until(() => evaluate("document.querySelector('#snmpBatchModal').getAttribute('aria-modal') === 'true'"));
        await pause(350);
        await cdp('Emulation.setCPUThrottlingRate', { rate: 4 });
        // Both discovery modes share one modal. Only closing it should resume map rendering.
        for (const mode of ['neighbors', 'network']) {
            await click(`[data-network-mode="${mode}"]`);
            if (!await evaluate("cy.container().classList.contains('map-discovery-covered')")) {
                throw Error('Map rendering resumed inside Discovery: ' + mode);
            }
        }
        checks.push('mode switches keep the background map covered');
        const range = '10.99.0.1-10.99.0.100';
        await evaluate(`(() => {
            const scope = document.querySelector('[data-network-scope]');
            scope.focus();
            const frames = [];
            const onInput = event => {
                const start = event.timeStamp;
                requestAnimationFrame(() => requestAnimationFrame(() => frames.push(performance.now() - start)));
            };
            scope.addEventListener('input', onInput);
            const map = window.cy;
            const png = map.png;
            let snapshots = 0;
            map.png = (...args) => { snapshots++; return png.apply(map, args); };
            const updates = setInterval(() => {
                map.edges()[0].data('labTick', performance.now());
                map.emit('snmp:display-changed');
            }, 100);
            window.finishDiscoveryTypingTest = () => {
                clearInterval(updates);
                scope.removeEventListener('input', onInput);
                map.png = png;
                frames.sort((a,b) => a - b);
                return { text: scope.value, keys: frames.length, snapshots,
                    p95FrameMs: Math.round(frames[Math.ceil(frames.length * .95) - 1]) };
            };
        })()`);
        for (const key of range) {
            await cdp('Input.dispatchKeyEvent', { type: 'keyDown', key, text: key });
            await cdp('Input.dispatchKeyEvent', { type: 'keyUp', key });
            await pause(65);
        }
        await pause(250);
        measurements.typing = await evaluate("window.finishDiscoveryTypingTest()");
        const mapCovered = await evaluate("cy.container().classList.contains('map-discovery-covered')");
        await cdp('Emulation.setCPUThrottlingRate', { rate: 1 });
        if (measurements.typing.text !== range || measurements.typing.keys !== range.length) {
            throw Error('Scope typing dropped characters: ' + JSON.stringify(measurements.typing));
        }
        if (mapCovered && measurements.typing.snapshots !== 0) throw Error('Minimap rendered during range entry');
        checks.push('real keystrokes enter the complete range while monitoring changes on a 393-device map');
    }
    const rangeEnd = `10.99.${Math.floor(size / 256)}.${size % 256}`;
    await input('[data-network-scope]', size === 8 ? '192.0.2.1-192.0.2.9\n192.0.2.1' : `10.99.0.1-${rangeEnd}\n10.99.0.1`);
    await click('[data-network-count]');
    await until(() => evaluate("document.querySelector('[data-network-count-text]').textContent" ).then(value => value === probes + ' IP')); checks.push('overlapping scope counted once');
    await image('01-scope');
    await bothThemes('stage-1-setup');
    if (size === 8) {
        for (const [width, height] of [[1366, 768], [1920, 1080]]) {
            await cdp('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
            if (!await evaluate("document.querySelector('[data-network-body]').scrollWidth <= document.querySelector('[data-network-body]').clientWidth + 1")) {
                throw Error('Horizontal workspace overflow at ' + width);
            }
            await image('setup-' + width);
        }
        await cdp('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1100, deviceScaleFactor: 1, mobile: false });
    }
    const started = Date.now();
    await evaluate("const start = document.querySelector('[data-network-start]'); start.click(); start.click()");
    await bothThemes('stage-2-scanning');
    if (size === 100) {
        await until(() => evaluate(`(() => {
            const bar = document.querySelector('[data-network-progress]');
            return bar.max === 100 && bar.value > 0 && bar.value < 100
                && document.querySelector('[data-network-results]').hidden;
        })()`));
        const summary = await evaluate(`fetch('/api/network-discovery/jobs').then(r=>r.json()).then(data=>
            fetch('/api/network-discovery/jobs/'+data.jobs[0].id+'?summary=1')).then(r=>r.json())`);
        if ('results' in summary || 'address_results' in summary.progress) throw Error('Progress response includes full results');
        await click('[data-network-refresh]');
        checks.push('inventory progress moves while the results table stays hidden');
        await image('01-inventory-progress');
    }
    await evaluate("bootstrap.Modal.getInstance(document.getElementById('snmpBatchModal')).hide()");
    await pause(500);
    if (dense && await evaluate("cy.container().classList.contains('map-discovery-covered')")) throw Error('Map remained covered after closing Discovery');
    await until(() => evaluate("fetch('/api/network-discovery/jobs').then(r=>r.json()).then(data=>data.jobs[0]?.status.startsWith('completed'))"), 120000);
    await evaluate("bootstrap.Modal.getInstance(document.getElementById('snmpBatchModal')).show()");
    checks.push('job continues after closing and reopening the modal');
    await until(() => evaluate("document.querySelector('[data-network-panel]').dataset.jobStatus.startsWith('completed')"));
    const jobs = await evaluate("fetch('/api/network-discovery/jobs').then(r=>r.json()).then(data=>data.jobs)");
    if (jobs.length !== 1) throw Error('Repeated start queued another job');
    await evaluate("const history = document.querySelector('[data-network-history]'); history.value = ''; history.dispatchEvent(new Event('change'))");
    if (!await evaluate("document.querySelector('[data-network-refresh]').disabled && document.querySelector('[data-network-results]').hidden")) {
        throw Error('Clearing history did not reset the results');
    }
    await evaluate(`{const history = document.querySelector('[data-network-history]'); history.value = ${JSON.stringify(jobs[0].id)}; history.dispatchEvent(new Event('change'));}`);
    await until(() => evaluate("!document.querySelector('[data-network-results]').hidden"));
    checks.push('double start is ignored and history selection can be cleared and restored');
    const count = await evaluate("document.querySelector('[data-network-devices]').children.length");
    if (count !== Math.min(size, 25)) throw Error('Unexpected page size: ' + count);
    const total = await evaluate("fetch('/api/network-discovery/jobs').then(r=>r.json()).then(data=>data.jobs[0].progress.devices)");
    if (total !== size) throw Error('Expected '+size+' identities, got ' + total);
    if (size === 8) {
        await click('[data-network-devices] .discovery-device-name');
        await until(() => evaluate("document.querySelector('[data-network-device-detail] input') !== null"));
        await image('02-device-details');
        await click('[data-network-tab="links"]');
        await evaluate("{const filter = document.querySelector('[data-network-link-filter]'); filter.value = 'review'; filter.dispatchEvent(new Event('input'))}");
        await until(() => evaluate("document.querySelectorAll('[data-network-links] .discovery-link').length === 1"));
        const checkBefore = await evaluate("document.querySelector('[data-network-links] input[type=checkbox]').disabled");
        if (!checkBefore) throw Error('Incomplete link can be imported without port validation');
        await click('[data-network-links] summary');
        await until(() => evaluate("document.querySelectorAll('.discovery-port-editor select').length === 2"));
        await evaluate("for (const select of document.querySelectorAll('.discovery-port-editor select')) { select.value = 'Gi0/8'; select.dispatchEvent(new Event('input')); }");
        await click('.discovery-port-editor button');
        await evaluate("{const filter = document.querySelector('[data-network-link-filter]'); filter.value = 'ready'; filter.dispatchEvent(new Event('input'))}");
        await until(() => evaluate("document.querySelectorAll('[data-network-links] input[type=checkbox]:checked:not(:disabled)').length === 7"));
        if (!await evaluate("!document.querySelector('[data-network-include-logical]').checked && document.querySelector('[data-network-include-logical]').getClientRects().length > 0")) {
            throw Error('Logical link opt-in is hidden or enabled by default');
        }
        await click('[data-network-include-logical]');
        await until(() => evaluate("document.querySelectorAll('[data-network-links] input[type=checkbox]:checked:not(:disabled)').length === 8"));
        await click('[data-network-include-logical]');
        await until(() => evaluate("document.querySelectorAll('[data-network-links] input[type=checkbox]:checked:not(:disabled)').length === 7"));
        await image('02-link-review');
        await click('[data-network-tab="devices"]');
        checks.push('device details load on demand and a reviewed link becomes selectable');
    }
    if (size > 25) {
        const sizes = await evaluate(`Promise.all(['', '?view=review'].map(async query =>
            (await (await fetch('/api/network-discovery/jobs/' + ${JSON.stringify(jobs[0].id)} + query)).text()).length))`);
        [measurements.fullResultSize, measurements.reviewResultSize] = sizes;
        if (sizes[1] > sizes[0] / (fixture ? 1 : 2)) throw Error('Review response retained bulk discovery data');
        checks.push('review loads a compact result without full interface walks or raw evidence');
        await click('[data-network-pages="devices"] button:last-child');
        const page = await evaluate("document.querySelector('[data-network-pages=devices] span').textContent");
        if (!page.startsWith('2 /')) throw Error('Device page did not advance');
        await click('[data-network-tab="links"]');
        const rendered = await evaluate("document.querySelector('[data-network-links]').childElementCount");
        if (rendered !== 25) throw Error('Unexpected link page size: ' + rendered);
        await click('[data-network-tab="devices"]');
        checks.push('device and link review render bounded pages');
    } measurements.discoveryMs = Date.now()-started; checks.push(probes+' responding addresses become '+size+' devices');
    await click('[data-network-tab="devices"]');
    await evaluate("const panel=document.querySelector('[data-network-device-detail]'); if (!panel.hidden) panel.querySelector('button').click()");
    await bothThemes('stage-3-results');
    if (size === 8) {
        await click('[data-network-tab="conflicts"]');
        await evaluate("document.querySelector('[data-network-partitions]').closest('details').open = true");
        await until(() => evaluate("document.querySelector('[data-network-partitions]').value.length > 0"));
        await click('[data-network-tab="diagnostics"]');
        await until(() => evaluate("document.querySelector('[data-network-statistics]').children.length === 15"));
        await evaluate(`(() => {
            const createUrl = URL.createObjectURL;
            const click = HTMLAnchorElement.prototype.click;
            URL.createObjectURL = blob => {
                window.labDiscoveryReport = blob.text();
                URL.createObjectURL = createUrl;
                return createUrl.call(URL, blob);
            };
            HTMLAnchorElement.prototype.click = function () {
                HTMLAnchorElement.prototype.click = click;
                if (!this.download) click.call(this);
            };
        })()`);
        await click('[data-network-export]');
        const reportText = await until(() => evaluate("window.labDiscoveryReport || null"));
        const report = JSON.parse(reportText);
        if (report.statistics.unique_devices !== 8 || reportText.includes('synthetic-only') || !report.links.length ||
            report.records.length !== report.statistics.neighbor_records || !report.records.every(row => row.source_ip && row.import_status)) {
            throw Error('Diagnostic export is missing topology data or includes credentials');
        }
        if (report.statistics.physical_links !== 7 || report.statistics.selected_links !== 7 || report.statistics.review_links !== 0) {
            throw Error('Diagnostics did not reflect the manually confirmed draft');
        }
        await image('02-diagnostics');
        checks.push('diagnostics show counts and export topology evidence without SNMP credentials');
    }
    const state = await evaluate("fetch('/_lab/state').then(r=>r.json())"); if (state.devices !== (dense ? 393 : 0)) throw Error('Map changed before import'); checks.push('working map untouched while scanning');
    if (await evaluate("!!document.querySelector('[data-network-tab=topology]')")) throw Error('Duplicate topology step remains');
    await click('[data-network-continue]');
    if (size === 8 && !await evaluate("!document.querySelector('[data-network-include-logical]').checked && document.querySelector('[data-network-include-logical]').getClientRects().length > 0")) {
        throw Error('Logical link opt-in disappeared on import');
    }
    await click('[data-network-preview]');
    await until(() => evaluate("!document.querySelector('[data-network-canvas]').hidden"));
    if (await evaluate("document.querySelector('[data-network-status]').textContent.includes('undefined')")) {
        throw Error('Topology surfaced a JavaScript error');
    }
    checks.push('one topology preview on import and partition toggle receives its event');
    if (dense) {
        await cdp('Emulation.setCPUThrottlingRate', { rate: 4 });
        measurements.interactions = await evaluate(`(async () => {
            const map = window.cy, png = map.png.bind(map);
            let snapshots = 0;
            map.png = (...args) => { snapshots++; return png(...args); };
            const updates = setInterval(() => {
                map.edges()[0].data('labTick', performance.now());
                map.emit('snmp:display-changed');
            }, 120);
            const frames = [];
            for (let i = 0; i < 16; i++) {
                const start = performance.now();
                document.querySelector('[data-network-tab="' + (i % 2 ? 'devices' : 'links') + '"]').click();
                await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
                frames.push(performance.now() - start);
                await new Promise(resolve => setTimeout(resolve, 125));
            }
            clearInterval(updates); map.png = png;
            frames.sort((a,b) => a-b);
            return { p95FrameMs: Math.round(frames[Math.floor(.95 * frames.length)]), snapshots };
        })()`);
        await cdp('Emulation.setCPUThrottlingRate', { rate: 1 });
    }
    await image('02-devices');
    await click('[data-network-back-review]');
    await click('[data-network-continue]');
    await click('[data-network-new-map]'); await input('[data-network-map-name]', 'Discovered lab topology');
    await evaluate("document.querySelector('[data-network-preview]').scrollIntoView({block:'center'})");
    await evaluate("document.querySelector('[data-network-layout]').value = 'incremental'");
    if (size === 8) await evaluate("document.querySelector('[data-network-routing]').value = 'orthogonal'");
    const previewStarted = Date.now();
    await click('[data-network-preview]');
    await until(() => evaluate("!document.querySelector('[data-network-import]').disabled"), 60000); measurements.previewMs = Date.now()-previewStarted; checks.push('existing Smart Layout Worker calculates zero-state preview');
    if (!await evaluate("document.querySelector('[data-network-layout]').value === 'full'")) {
        throw Error('New-map import did not select full engineering placement');
    }
    checks.push('new map uses full placement even if incremental mode was selected');
    await image('03-preview');
    await bothThemes('stage-4-import');
    if (size === 8) { await evaluate('toggleTheme()'); await image('03-preview-dark'); await evaluate('toggleTheme()'); }
    const imported = Date.now();
    await click('[data-network-import]');
    await until(() => evaluate("!document.querySelector('[data-network-open-map]').hidden"));
    await image('03-import-receipt');
    await click('[data-network-open-map]');
    await until(() => evaluate("!!window.cy && cy.nodes().filter(n=>!n.data('isGroup')&&!n.data('isShape')).length").then(count=>count===size));
    topology = await evaluate("({nodes:cy.nodes().length,edges:cy.edges().length})"); if (topology.edges !== expectedLinks) throw Error('Expected '+expectedLinks+' physical links, got '+topology.edges); measurements.importAndRenderMs=Date.now()-imported; checks.push('atomic import creates '+size+' devices and '+expectedLinks+' links');
    if (size === 8 && !fixture) {
        if (!await evaluate("Array.from(cy.edges()).every(edge => edge.data('link_type') === '1G' && edge.data('width') === 3 && edge.data('color') === '#3b82f6')")) {
            throw Error('Discovered links did not use their 1G appearance preset');
        }
        if (!await evaluate(`(() => {
            const select = document.querySelector('#link_type');
            select.value = '40G';
            select.dispatchEvent(new Event('change', { bubbles: true }));
            return document.querySelector('#link_line_width').value === '5' &&
                document.querySelector('#link_line_color').value.toLowerCase() === '#6366f1' &&
                document.querySelector('#link_line_style').value === 'solid';
        })()`)) throw Error('Manual link form did not apply the shared capacity preset');
        checks.push('imported physical links and the manual link form use capacity presets');
    }
    if (size === 8) await evaluate('void window.resetZoom()');
    await image('04-imported-map');
    // The actual application UI must send equivalent graphs after the
    // Discovery transaction changes the temporary IDs to database IDs.
    const discoveryReport = await evaluate("JSON.parse(sessionStorage.getItem('ule-test-discovery'))");
    if (!discoveryReport) throw Error('Discovery layout diagnostic missing');
    await evaluate(observeLayout);
    await evaluate("sessionStorage.removeItem('ule-test-map')");
    await click('#smartLayoutOpen');
    await until(() => evaluate("document.querySelector('#smartLayoutDialog').open"));
    await evaluate(`(() => {
        const dialog = document.querySelector('#smartLayoutDialog');
        dialog.querySelector('[data-layout="mode"]').value = 'full';
        dialog.querySelector('[data-layout="orthogonal"]').checked = ${size === 8};
        dialog.querySelector('[data-layout="mode"]').dispatchEvent(new Event('change', { bubbles: true }));
        dialog.querySelector('[data-layout="calculate"]').click();
    })()`);
    await until(() => evaluate("!!sessionStorage.getItem('ule-test-map')"), 60000);
    const mapReport = await evaluate("JSON.parse(sessionStorage.getItem('ule-test-map'))");
    const normalized = report => ({
        nodes: report.request.topology.nodes.map(({ id, hostname, type, w, h, label, role }) =>
            ({ id, hostname, type, w, h, label, role })),
        edges: report.request.topology.edges.map(({ source, target, speed }) => ({ source, target, speed })),
    });
    const first = discoveryReport.result.candidates[discoveryReport.result.preferred];
    const second = mapReport.result.candidates[mapReport.result.preferred];
    const geometry = result => ({ positions: result.positions, routes: result.routes || {},
        strategies: result.strategies.map(({ profile, actual, nodes, groups }) => ({ profile, actual, nodes, groups })),
        quality: Object.fromEntries(Object.entries(result.metrics.geometry?.after || result.metrics.after)
            .filter(([key]) => key !== 'displacement')) });
    await writeFile(join(out, 'ule-equivalence.json'), JSON.stringify({
        discovery: discoveryReport, map: mapReport,
        inputEqual: JSON.stringify(normalized(discoveryReport)) === JSON.stringify(normalized(mapReport)),
        resultEqual: JSON.stringify(geometry(first)) === JSON.stringify(geometry(second)),
    }, null, 2));
    if (JSON.stringify(normalized(discoveryReport)) !== JSON.stringify(normalized(mapReport)))
        throw Error('Unified layout graph differs after import');
    if (JSON.stringify(geometry(first)) !== JSON.stringify(geometry(second)))
        throw Error('Unified layout geometry differs after import');
    if (!mapReport.request.topology.nodes.every(node => {
        const at = first.positions[node.id];
        return at && Math.hypot(node.x - at.x, node.y - at.y) < 1e-6;
    })) throw Error('Imported coordinates differ from the Discovery preview');
    checks.push('actual Discovery and editor full-layout graph, algorithms, positions, routes and quality are equivalent');
    await until(() => evaluate("document.querySelector('[data-layout=variants]').options.length > 0"));
    await bothThemes('ule-existing-preview');
    await click('#smartLayoutDialog [data-layout=close]');
    }
    if (fixture) {
        // The saved baseline map uses the exported coordinates. Exercise the
        // real editor, persistence and undo/redo on an isolated lab database.
        await cdp('Page.navigate', { url: `http://127.0.0.1:${ready.port}/map/${ready.baseline_id}` });
        await until(() => evaluate(`window.currentMapId === ${ready.baseline_id} && window.cy?.nodes('[!isGroup][!isShape]').length === ${size}`));
        const positions = () => evaluate("JSON.stringify(cy.nodes('[!isGroup][!isShape]').map(n => [n.id(), n.position().x, n.position().y]).sort((a,b)=>a[0].localeCompare(b[0])))");
        const membership = () => evaluate("JSON.stringify(cy.nodes().map(n => [n.id(), n.parent()[0]?.id() || null]).sort((a,b)=>a[0].localeCompare(b[0])))");
        const originalMembership = await membership();
        const shapes = () => evaluate("JSON.stringify(cy.nodes('[?isShape]').map(n=>[n.id(),n.position(),n.data('width'),n.data('height'),n.data('shape_type'),n.data('target_map_id')]))");
        const originalShapes = await shapes();
        topology = topology || await evaluate("({nodes:cy.nodes('[!isGroup][!isShape]').length,edges:cy.edges().length,groups:cy.nodes('[?isGroup]').length})");
        const original = await positions();
        await evaluate('void window.resetZoom()');
        await bothThemes('real-baseline');
        await evaluate('void cy.zoom(0.18); void cy.center()');
        await image('real-baseline-equal');
        await evaluate(observeLayout);
        await evaluate("sessionStorage.removeItem('ule-test-positions-map')");
        await click('#smartLayoutOpen');
        await until(() => evaluate("document.querySelector('#smartLayoutDialog').open"));
        await evaluate(`(() => {
            const dialog = document.querySelector('#smartLayoutDialog');
            dialog.querySelector('[data-layout="mode"]').value = ${JSON.stringify(applyVariant || 'full')};
            dialog.querySelector('[data-layout="mode"]').dispatchEvent(new Event('change', { bubbles: true }));
            if (${process.argv.includes('--orthogonal')}) {
                const routing = dialog.querySelector('[data-layout="orthogonal"]');
                if (routing.closest('label').hidden) throw Error('Routing option unavailable');
                routing.checked = true;
                routing.dispatchEvent(new Event('change', { bubbles: true }));
                if (${process.argv.includes('--blocked-only')}) {
                    const selective = dialog.querySelector('[data-layout="blockedOnly"]');
                    if (selective.closest('label').hidden) throw Error('Obstacle routing unavailable');
                    selective.checked = true;
                }
            }
            dialog.querySelector('[data-layout="calculate"]').click();
        })()`);
        await until(() => evaluate("document.querySelector('[data-layout=variants]').options.length > 0"), 60000);
        await until(() => evaluate("!!sessionStorage.getItem('ule-test-positions-map')"), 60000);
        await bothThemes('real-layout-preview');
        await writeFile(join(out, 'preview-report.json'), JSON.stringify(await evaluate("JSON.parse(sessionStorage.getItem('ule-test-map'))"), null, 2));
        const recommendedIndex = await evaluate("document.querySelector('[data-layout=variants]').value");
        const variants = await evaluate("JSON.parse(sessionStorage.getItem('ule-test-map')).result.candidates.map((c,index)=>({index,variant:c.variant,applicable:c.applicable}))");
        for (const candidate of variants.filter(c => c.applicable && c.variant !== 'original')) {
            await evaluate(`(() => { const select=document.querySelector('[data-layout=variants]'); select.value=${JSON.stringify(String(candidate.index))}; select.dispatchEvent(new Event('change')); })()`);
            await click('#smartLayoutDialog [data-layout=fit]');
            await bothThemes('real-candidate-' + candidate.variant);
        }
        const selectedIndex = applyVariant ? variants.find(candidate => candidate.variant === applyVariant && candidate.applicable)?.index : recommendedIndex;
        if (selectedIndex === undefined) throw Error('Requested candidate is unavailable: ' + applyVariant);
        await evaluate(`(() => { const select=document.querySelector('[data-layout=variants]'); select.value=${JSON.stringify(String(selectedIndex))}; select.dispatchEvent(new Event('change')); })()`);
        await click('#smartLayoutDialog [data-layout=fit]');
        if (await positions() !== original) throw Error('Real preview changed the baseline');
        const advertised = await evaluate("JSON.parse(sessionStorage.getItem('ule-test-positions-map'))[Number(document.querySelector('[data-layout=variants]').value)]");
        const previewIds = await evaluate("JSON.parse(sessionStorage.getItem('ule-routes-map'))[Number(document.querySelector('[data-layout=variants]').value)]");
        await click('#smartLayoutDialog [data-layout=apply]');
        await until(() => evaluate("!document.querySelector('#smartLayoutDialog').open"));
        const applied = await positions();
        const automaticRoutes = () => evaluate("cy.edges().filter(e => e.data('manual_route')?.origin === 'layout').map(e => e.id()).sort()");
        const drawn = await automaticRoutes();
        if (process.argv.includes('--orthogonal')) {
            if (!drawn.length || JSON.stringify(drawn) !== JSON.stringify(previewIds)) throw Error('Automatic routes differ from preview');
        }
        if (applied === original) throw Error('Real layout did not move devices');
        await writeFile(join(out, 'geometry-apply.json'), JSON.stringify({ advertised, applied: JSON.parse(applied) }, null, 2));
        const unchanged = new Map(JSON.parse(original).map(([id, x, y]) => [id, { x, y }]));
        for (const [id, x, y] of JSON.parse(applied)) {
            const at = advertised[id] || unchanged.get(id);
            if (!at || Math.hypot(at.x - x, at.y - y) > 1e-6) throw Error(`Applied coordinates differ from Smart Layout preview for ${id}`);
        }
        await evaluate('void window.resetZoom()');
        await bothThemes('real-applied');
        await evaluate('void cy.zoom(0.18); void cy.center()');
        await image('real-applied-equal');
        await evaluate(`(() => {
            const main = cy.elements().components().sort((a,b) => b.nodes().length - a.nodes().length)[0];
            cy.fit(main, 70);
        })()`);
        await bothThemes('real-main');
        await evaluate(`(() => {
            const hub = cy.nodes().sort((a,b) => b.neighborhood('node').length - a.neighborhood('node').length)[0];
            cy.zoom(0.65); cy.center(hub);
        })()`);
        await bothThemes('real-star-detail');
        await evaluate(`(() => {
            const hub = cy.nodes('[!isGroup][!isShape]').sort((a,b) => b.neighborhood('node').length - a.neighborhood('node').length)[0];
            cy.fit(hub.closedNeighborhood(), 70);
        })()`);
        await bothThemes('real-star-fit');
        await evaluate('window.undo()');
        if (await positions() !== original) throw Error('Undo did not restore exported coordinates');
        if (process.argv.includes('--orthogonal') && (await automaticRoutes()).length) throw Error('Undo left layout routes');
        await evaluate('window.redo()');
        if (await positions() !== applied) throw Error('Redo did not restore calculated coordinates');
        if (JSON.stringify(await automaticRoutes()) !== JSON.stringify(drawn)) throw Error('Redo changed route IDs');
        await cdp('Page.reload');
        await until(() => evaluate(`window.currentMapId === ${ready.baseline_id} && window.cy?.nodes('[!isGroup][!isShape]').length === ${size}`));
        if (await positions() !== applied) throw Error('Reloaded map differs from applied coordinates');
        if (JSON.stringify(await automaticRoutes()) !== JSON.stringify(drawn)) throw Error('Reload changed route IDs');
        if (await membership() !== originalMembership) throw Error('Layout changed group membership');
        if (await shapes() !== originalShapes) throw Error('Layout changed existing shapes');
        const exported = await evaluate(`fetch('/api/map/${ready.baseline_id}/export').then(r=>r.json())`);
        if (exported.devices?.length !== size || exported.links?.length !== expectedLinks) throw Error('Real map export lost devices or links');
        if (exported.groups?.length !== (fixture.groups?.length || 0)) throw Error('Real map export lost a user group, including empty groups');
        if (exported.shapes?.length !== expectedShapes) throw Error('Real map export lost shapes');
        await writeFile(join(out, 'editor-report.json'), JSON.stringify(await evaluate("JSON.parse(sessionStorage.getItem('ule-test-map'))"), null, 2));
        await evaluate('void window.resetZoom()');
        await bothThemes('real-reopened');
        checks.push('exported real topology preview, apply, undo, redo, reload and map export preserve devices and all physical links');
    }

    if (size === 8) {
        await evaluate("window.dispatchEvent(new CustomEvent('linkvision:inspect-device', {detail:{node:cy.nodes().filter(n=>n.data('name')==='CORE').first()}}))");
        await until(() => evaluate("!document.querySelector('#inspectorDiscoverySnmpIp').hidden"));
        if (!await evaluate(`(() => {
            const address = document.querySelector('#inspectorDiscoverySnmpIp');
            const ip = document.querySelector('#inspectorIp');
            return Math.abs(address.getBoundingClientRect().left-ip.getBoundingClientRect().left) < 1 &&
                address.scrollWidth <= address.clientWidth + 1;
        })()`)) throw Error('Discovery SNMP address is not aligned with the device IP');
        await bothThemes('04-inspector-snmp');
        await click('#inspectorClose');
        checks.push('device inspector aligns the discovery SNMP address with the IP row');
        const longHostname = 'distribution-' + 'regional-'.repeat(16) + 'example.net';
        await evaluate(`(() => { const node=cy.nodes('[!isGroup][!isShape]')[0]; node.data('name', ${JSON.stringify(longHostname)}); })()`);
        await until(() => evaluate(`[...document.querySelectorAll('.lv-dev-label__name')].some(el => el.textContent === ${JSON.stringify(longHostname)})`));
        const hostnameFits = await evaluate(`(() => { const el=[...document.querySelectorAll('.lv-dev-label__name')].find(el => el.textContent === ${JSON.stringify(longHostname)}); return el.scrollWidth <= el.clientWidth + 1; })()`);
        if (!hostnameFits) throw Error('Long hostname overflows its device card');
        await evaluate("document.documentElement.dataset.theme = 'dark'; void cy.zoom(1); void cy.center(cy.nodes('[!isGroup][!isShape]')[0]);");
        await image('04-dark-long-hostname');
        await evaluate("document.documentElement.dataset.theme = 'light'; void window.resetZoom();");
        checks.push('long hostname remains complete in the rendered device card');
    }
    if (size === 1000) {
        const visible = await evaluate("cy.nodes().filter(n=>{const b=n.renderedBoundingBox();return b.x2>0&&b.y2>0&&b.x1<cy.width()&&b.y1<cy.height()}).length");
        if (!visible) throw Error('Imported viewport contains no devices'); checks.push('large map opens a visible key-node area');
        await evaluate('void window.resetZoom()'); await image('05-overview-limit');
    }
    if (size === 8) {
        await evaluate("bootstrap.Modal.getOrCreateInstance(document.getElementById('snmpBatchModal')).show()");
        await click('[data-network-mode="network"]');
        await until(() => evaluate("document.querySelector('[data-network-profiles]').options.length > 0"));
        await until(() => evaluate("!document.querySelector('[data-network-reuse-panel]').hidden"));
        await click('[data-network-reuse]');
        await until(() => evaluate("document.querySelector('[data-network-panel]').dataset.jobStatus.startsWith('completed')"));
        await click('[data-network-tab="links"]');
        await until(() => evaluate("Array.from(document.querySelectorAll('.discovery-link-meta strong')).filter(e => e.textContent === 'Уже на карте').length === 7"));
        checks.push('imported history reconciles against the current map and identifies existing links');
        const reusedJob = await evaluate("document.querySelector('[data-network-history]').value");
        await click('[data-network-scan-settings]');
        await input('[data-network-scope]', '192.0.2.1-192.0.2.9'); await click('[data-network-start]');
        await until(() => evaluate(`document.querySelector('[data-network-history]').value !== ${JSON.stringify(reusedJob)}
            && document.querySelector('[data-network-panel]').dataset.jobStatus.startsWith('completed')`));
        await click('[data-network-continue]');
        await click('[data-network-preview]');
        await until(() => evaluate("!document.querySelector('[data-network-import]').disabled"));
        await click('[data-network-import]');
        await until(() => evaluate("fetch('/api/network-discovery/jobs').then(r=>r.json()).then(data=>data.jobs[0]?.status==='imported' && !data.jobs[0].imported.devices.length && !data.jobs[0].imported.links.length)"));
        checks.push('repeat discovery imports zero duplicate devices or links without requiring new positions');
        const segmentBefore = await evaluate("fetch('/_lab/segment').then(r => r.json())");
        await evaluate(`(() => {
            const history = document.querySelector('[data-network-history]');
            history.value = ${JSON.stringify(reusedJob)};
            history.dispatchEvent(new Event('change'));
        })()`);
        await until(() => evaluate("document.querySelector('[data-network-panel]').dataset.jobStatus.startsWith('completed')"));
        await click('[data-network-continue]');
        await evaluate(`(() => {
            const target = document.querySelector('[data-network-target-map]');
            target.value = ${JSON.stringify(String(ready.segment_id))};
            target.dispatchEvent(new Event('change'));
        })()`);
        await click('[data-network-go-target]');
        await until(() => evaluate(`location.pathname === '/map/${ready.segment_id}' &&
            document.querySelector('[data-network-panel]').dataset.jobStatus.startsWith('completed')`));
        await evaluate(`void cy.autounselectify(false); void cy.getElementById('${ready.segment_core}').select();`);
        await click('[data-network-tab="links"]'); await click('[data-network-continue]');
        if (!await evaluate("!document.querySelector('[data-network-layout-scope]').closest('label').hidden")) {
            throw Error('Selected segment layout is unavailable');
        }
        await evaluate("document.querySelector('[data-network-layout-scope]').value = 'selected'");
        await click('[data-network-preview]');
        await until(() => evaluate("!document.querySelector('[data-network-import]').disabled"));
        await image('05-existing-segment');
        await click('[data-network-import]');
        await until(() => evaluate("!document.querySelector('[data-network-open-map]').hidden"));
        await click('[data-network-open-map]');
        await until(() => evaluate("!!window.cy && cy.nodes('[!isGroup][!isShape]').length === 9 && cy.edges().length === 8"));
        if (JSON.stringify(segmentBefore) !== JSON.stringify(await evaluate("fetch('/_lab/segment').then(r => r.json())"))) {
            throw Error('Import changed coordinates, groups, monitoring or a manual connection in the target segment');
        }
        checks.push('confirmed results transfer to another existing map and a selected segment retains its existing positions, groups, route and disabled monitoring');
        await cdp('Page.navigate', { url: `http://127.0.0.1:${ready.port}/map/${ready.locked_id}` });
        await until(() => evaluate(`window.currentMapId === ${ready.locked_id} && !!document.querySelector('[data-network-options] input')`));
        await evaluate("bootstrap.Modal.getOrCreateInstance(document.getElementById('snmpBatchModal')).show()");
        await click('[data-network-mode="network"]');
        await until(() => evaluate("document.querySelector('[data-network-profiles]').options.length > 0"));
        await click('[data-network-scan-settings]');
        const previousLockedRun = await evaluate("document.querySelector('[data-network-history]').value");
        await input('[data-network-scope]', '192.0.2.1-192.0.2.2');
        await click('[data-network-start]');
        await until(() => evaluate(`document.querySelector('[data-network-panel]').dataset.jobStatus.startsWith('completed')
            && document.querySelector('[data-network-history]').value !== ${JSON.stringify(previousLockedRun)}
            && fetch('/api/network-discovery/jobs').then(response => response.json()).then(data =>
                data.jobs[0]?.status.startsWith('completed') && data.jobs[0]?.map_id === null)`));
        await click('[data-network-continue]');
        if (!await evaluate(`(() => {
            const newMap = document.querySelector('[data-network-new-map]');
            return newMap.checked && newMap.disabled
                && !document.querySelector('[data-network-target-unavailable]').hidden
                && !document.querySelector('[data-network-map-choice]').hidden
                && !document.querySelector('[data-network-panel]').textContent.includes('Target map unavailable');
        })()`)) throw Error('Locked map did not offer another import destination');
        await input('[data-network-map-name]', 'Discovery from locked map');
        await click('[data-network-preview]');
        await until(() => evaluate("!document.querySelector('[data-network-import]').disabled"));
        await image('07-locked-map-discovery');
        checks.push('discovery from a locked map completes and offers a new or another existing map for import');
        await cdp('Page.navigate', { url: `http://127.0.0.1:${ready.port}/_lab/empty` });
        await until(() => evaluate("!!document.querySelector('[data-network-options] input')"));
        await click('#networkDiscoveryCreate');
        await until(() => evaluate("document.querySelector('[data-network-profiles]').options.length > 0"));
        const standalone = await evaluate("!window.cy && document.querySelector('[data-network-new-map]').checked && document.querySelector('[data-network-new-map]').disabled");
        if (!standalone) throw Error('Standalone Discovery requires an editor');
        const previousStandaloneRun = await evaluate("document.querySelector('[data-network-history]').value");
        await evaluate("const button = document.querySelector('[data-network-scan-settings]'); if (!button.hidden) button.click()");
        await input('[data-network-scope]', '192.0.2.1-192.0.2.2'); await click('[data-network-start]');
        await until(() => evaluate(`document.querySelector('[data-network-panel]').dataset.jobStatus.startsWith('completed')
            && document.querySelector('[data-network-history]').value !== ${JSON.stringify(previousStandaloneRun)}`));
        await click('[data-network-continue]');
        await input('[data-network-map-name]', 'No editor discovery'); await click('[data-network-preview]');
        await until(() => evaluate("!document.querySelector('[data-network-import]').disabled"));
        if (!await evaluate("document.querySelector('[data-network-selection-summary]').textContent.includes('Добавится связей · 2')")) {
            throw Error('Preview did not include the confirmed out-of-scope LLDP link');
        }
        await image('06-without-editor');
        await click('[data-network-include-logical]');
        await until(() => evaluate("document.querySelector('[data-network-import]').disabled && document.querySelector('[data-network-selection-summary]').textContent.includes('Добавится связей · 3')"));
        await click('[data-network-preview]');
        await until(() => evaluate("!document.querySelector('[data-network-import]').disabled"));
        await click('[data-network-import]');
        await until(() => evaluate("!document.querySelector('[data-network-open-map]').hidden"));
        await click('[data-network-open-map]');
        await until(() => evaluate("!!window.cy && cy.nodes().length===8 && cy.edges().length===3"));
        checks.push('logical links stay disabled by default and are imported when explicitly enabled, along with the out-of-scope physical link');
        await evaluate(`fetch('/set-language/en', { method: 'POST', headers: {
            'X-CSRFToken': document.querySelector('meta[name="csrf-token"]')?.content || ''
        } }).then(response => response.ok)`);
        await cdp('Page.navigate', { url: `http://127.0.0.1:${ready.port}/_lab/empty` });
        await until(() => evaluate("document.documentElement.lang === 'en' && !!document.querySelector('[data-network-options] input')"));
        await click('#networkDiscoveryCreate');
        await until(() => evaluate("document.querySelector('[data-network-start]').textContent.trim() === 'Start discovery'"));
        if (!await evaluate(`document.querySelector('[data-network-sort]').getAttribute('aria-label') === 'Sort'
            && document.querySelector('.discovery-device-table thead').textContent.includes('Primary IP')
            && fetch('/api/network-discovery/jobs/missing').then(r => r.json()).then(data => data.error === 'Discovery not found')`)) {
            throw Error('English discovery labels or public error were not translated');
        }
        await image('07-English-setup');
        checks.push('English localization renders the Discovery workspace');
        await until(() => evaluate("!document.querySelector('[data-network-repeat]').disabled"));
        const original = await evaluate("document.querySelector('[data-network-history]').value");
        await evaluate("document.querySelector('[data-network-history-panel]').open = true");
        await image('08-history-actions');
        await click('[data-network-refresh]');
        await until(() => evaluate("document.querySelector('[data-network-status]').textContent.includes('Saved results refreshed')"));
        await click('[data-network-repeat]');
        await until(() => evaluate(`document.querySelector('[data-network-history]').value !== ${JSON.stringify(original)}
            && document.querySelector('[data-network-panel]').dataset.jobStatus.startsWith('completed')`));
        if (await evaluate("document.querySelector('[data-network-include-logical]').checked")) throw Error('Repeat scan inherited logical link opt-in');
        await evaluate("window.confirm = () => true");
        await click('[data-network-delete]');
        await until(() => evaluate("document.querySelector('[data-network-history]').value === ''"));
        await click('[data-network-clear-history]');
        await until(() => evaluate("document.querySelector('[data-network-history]').options.length === 1"));
        checks.push('history reload, repeat scan, delete selected and clear finished runs');

    }
    measurements.importServerMs = await evaluate("fetch('/api/network-discovery/jobs').then(r=>r.json()).then(data=>data.jobs[0]?.imported?.elapsed_ms)");
    await writeFile(join(out, 'lab-server.txt'), serverErrors);
    await writeFile(join(out, 'browser.json'), JSON.stringify({ checks, errors, topology, measurements }, null, 2));
    console.log(JSON.stringify({ checks, errors, topology, measurements }));
    if (errors.length) process.exitCode = 1;
} catch (error) {
    await writeFile(join(out, 'failure.json'), JSON.stringify({ error: error.stack, checks, errors, serverErrors }, null, 2));
    throw error;
} finally {
    clearTimeout(deadline);
    if (socket?.readyState === WebSocket.OPEN) {
        socket.send(JSON.stringify({ id: 999999999, method: 'Browser.close' }));
        await pause(200);
    }
    socket?.close(); child?.kill(); server.kill();
    if (resolve(profile, '..') === resolve(tmpdir()) && basename(profile).startsWith('linkvision-discovery-test-')) await rm(profile, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
}
