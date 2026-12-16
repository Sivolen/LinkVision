import { spawn } from 'node:child_process';
import { readFile, mkdir, writeFile, mkdtemp, rm } from 'node:fs/promises';
import { resolve, join, basename } from 'node:path';
import { tmpdir } from 'node:os';
const [browser, output, python = '../../.venv/Scripts/python.exe'] = process.argv.slice(2);
if (!browser || !output) throw Error('Provide Chromium browser executable and output directory');
const size = Number(process.argv[5] || 8), probes = size === 8 ? 9 : size, expectedLinks = size === 8 ? 7 : size * 2;
const measurements = {};
const out = resolve(output); await mkdir(out, { recursive: true });
const lab = await mkdtemp(join(out, 'lab-'));
const profile = await mkdtemp(join(tmpdir(), 'linkvision-discovery-test-'));
const server = spawn(python, ['scripts/network_discovery_lab.py', lab, String(size)], { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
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
    socket.addEventListener('message', event => { const data = JSON.parse(event.data); if (data.id) { const p = pending.get(data.id); pending.delete(data.id); data.error ? p.reject(Error(data.error.message)) : p.resolve(data.result); } else if (data.method === 'Runtime.exceptionThrown') errors.push(data.params.exceptionDetails.text + ': ' + data.params.exceptionDetails.exception?.description); });
    const cdp = (method, params = {}) => new Promise((resolve, reject) => { const id = ++next; setTimeout(() => { if (pending.delete(id)) reject(Error('CDP timeout: ' + method)); }, 15000).unref(); pending.set(id, { resolve, reject }); socket.send(JSON.stringify({ id, method, params })); });
    const evaluate = async expression => { const result = await cdp('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }); if (result.exceptionDetails) throw Error(result.exceptionDetails.exception?.description); return result.result.value; };
    await cdp('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1100, deviceScaleFactor: 1, mobile: false });
    await cdp('Runtime.enable');
    await until(() => evaluate("!!document.querySelector('[data-network-options] input')"));
    const click = selector => evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);
    const input = (selector, value) => evaluate(`{ const e=document.querySelector(${JSON.stringify(selector)}); e.value=${JSON.stringify(value)}; e.dispatchEvent(new Event('input',{bubbles:true})); }`);
    const image = async name => { await pause(250); const { data } = await cdp('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false }); await writeFile(join(out, name + '.png'), Buffer.from(data, 'base64')); };
    await evaluate("bootstrap.Modal.getOrCreateInstance(document.getElementById('snmpBatchModal')).show()");
    await click('[data-network-mode="network"]');
    await until(() => evaluate("document.querySelector('[data-network-profiles]').options.length > 0"));
    const rangeEnd = `10.99.${Math.floor(size / 256)}.${size % 256}`;
    await input('[data-network-scope]', size === 8 ? '192.0.2.1-192.0.2.9\n192.0.2.1' : `10.99.0.1-${rangeEnd}\n10.99.0.1`);
    await click('[data-network-count]');
    await until(() => evaluate("document.querySelector('[data-network-count-text]').textContent" ).then(value => value === probes + ' IP')); checks.push('overlapping scope counted once');
    await image('01-scope');
    const started = Date.now();
    await evaluate("const start = document.querySelector('[data-network-start]'); start.click(); start.click()");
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
        await image('02-link-review');
        await click('[data-network-tab="devices"]');
        checks.push('device details load on demand and a reviewed link becomes selectable');
    }
    if (size > 25) {
        const sizes = await evaluate(`Promise.all(['', '?view=review'].map(async query =>
            (await (await fetch('/api/network-discovery/jobs/' + ${JSON.stringify(jobs[0].id)} + query)).text()).length))`);
        [measurements.fullResultSize, measurements.reviewResultSize] = sizes;
        if (sizes[1] > sizes[0] / 2) throw Error('Review response retained bulk discovery data');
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
    const state = await evaluate("fetch('/_lab/state').then(r=>r.json())"); if (state.devices !== 0) throw Error('Map changed before import'); checks.push('working map untouched while scanning');
    await image('02-devices');
    await click('[data-network-tab="import"]');
    await click('[data-network-new-map]'); await input('[data-network-map-name]', 'Discovered lab topology');
    await evaluate("document.querySelector('[data-network-preview]').scrollIntoView({block:'center'})");
    const previewStarted = Date.now();
    await click('[data-network-preview]');
    await until(() => evaluate("!document.querySelector('[data-network-import]').disabled"), 60000); measurements.previewMs = Date.now()-previewStarted; checks.push('existing Smart Layout Worker calculates zero-state preview');
    await image('03-preview');
    if (size === 8) { await evaluate('toggleTheme()'); await image('03-preview-dark'); await evaluate('toggleTheme()'); }
    const imported = Date.now();
    await click('[data-network-import]');
    await until(() => evaluate("!!window.cy && cy.nodes().filter(n=>!n.data('isGroup')&&!n.data('isShape')).length").then(count=>count===size));
    const topology = await evaluate("({nodes:cy.nodes().length,edges:cy.edges().length})"); if (topology.edges !== expectedLinks) throw Error('Expected '+expectedLinks+' physical links, got '+topology.edges); measurements.importAndRenderMs=Date.now()-imported; checks.push('atomic import creates '+size+' devices and '+expectedLinks+' links');
    if (size === 8) await evaluate('void cy.fit(undefined,70)');
    await image('04-imported-map');
    if (size === 1000) {
        const visible = await evaluate("cy.nodes().filter(n=>{const b=n.renderedBoundingBox();return b.x2>0&&b.y2>0&&b.x1<cy.width()&&b.y1<cy.height()}).length");
        if (!visible) throw Error('Imported viewport contains no devices'); checks.push('large map opens a visible key-node area');
        await evaluate('void cy.fit(undefined,70)'); await image('05-overview-limit');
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
        await click('[data-network-tab="import"]');
        await click('[data-network-preview]');
        await until(() => evaluate("!document.querySelector('[data-network-import]').disabled"));
        await click('[data-network-import]');
        await until(() => evaluate("fetch('/api/network-discovery/jobs').then(r=>r.json()).then(data=>data.jobs[0]?.status==='imported' && !data.jobs[0].imported.devices.length && !data.jobs[0].imported.links.length)"));
        checks.push('repeat discovery imports zero duplicate devices or links without requiring new positions');
        await cdp('Page.navigate', { url: `http://127.0.0.1:${ready.port}/_lab/empty` });
        await until(() => evaluate("!!document.querySelector('[data-network-options] input')"));
        await click('#networkDiscoveryCreate');
        await until(() => evaluate("document.querySelector('[data-network-profiles]').options.length > 0"));
        const standalone = await evaluate("!window.cy && document.querySelector('[data-network-new-map]').checked && document.querySelector('[data-network-new-map]').disabled");
        if (!standalone) throw Error('Standalone Discovery requires an editor');
        await input('[data-network-scope]', '192.0.2.1-192.0.2.2'); await click('[data-network-start]');
        await until(() => evaluate("document.querySelector('[data-network-panel]').dataset.jobStatus.startsWith('completed')"));
        await click('[data-network-tab="import"]');
        await input('[data-network-map-name]', 'No editor discovery'); await click('[data-network-preview]');
        await until(() => evaluate("!document.querySelector('[data-network-import]').disabled"));
        await image('06-without-editor'); await click('[data-network-import]');
        await until(() => evaluate("!!window.cy && cy.nodes().length===2 && cy.edges().length===1"));
        checks.push('new map discovery, layout and import work without an existing Cytoscape editor');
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
    clearTimeout(deadline); socket?.close(); child?.kill(); server.kill();
    if (resolve(profile, '..') === resolve(tmpdir()) && basename(profile).startsWith('linkvision-discovery-test-')) await rm(profile, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
}
