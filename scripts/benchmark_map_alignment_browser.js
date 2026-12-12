// Bundled by benchmark_map_alignment.mjs against the baseline and working tree.
const nextPaint = () => new Promise(requestAnimationFrame);
const ready = async () => { await nextPaint(); await nextPaint(); };
const settingsKey = 'linkvision:alignment:1';
const report = { userAgent: navigator.userAgent, dpr: devicePixelRatio, checks: [], runs: [] };
const map = document.querySelector('#cy');
const mode = window.phase;
const stats = values => {
    const sorted = [...values].sort((a, b) => a - b);
    const p = q => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))];
    return { p50: p(.5), p95: p(.95), p99: p(.99), max: sorted.at(-1) };
};
Object.assign(window, { canEditMap: true, currentMapId: 1, currentUserId: 1 });

function node(id, x, y, extra = {}) {
    return { data: { id: String(id), name: `Switch ${id}`, ip: '192.0.2.1', ...extra }, position: { x, y } };
}

function graph(elements, settings, labels) {
    localStorage.setItem(settingsKey, JSON.stringify(settings));
    const cy = cytoscape({
        container: map, elements, style: CY_STYLE, layout: { name: 'preset', fit: false }, minZoom: .1, maxZoom: 5,
    });
    const { saveState, prepareState } = initUndoRedo(cy);
    window.saveState = saveState;
    initInteractions(cy, prepareState);
    initModes(cy);
    setMode('select');
    let disposeLabels;
    if (labels) {
        initDeviceLabels(cy);
        disposeLabels = initLinkLabels(cy);
    }
    return { cy, close() { disposeLabels?.(); cleanupAll(); cy.destroy(); window.canEditMap = true; } };
}

function pointer(type, { x, y }, altKey = false) {
    const bounds = map.getBoundingClientRect();
    const event = new MouseEvent(type, {
        bubbles: true, cancelable: true, clientX: x + bounds.left, clientY: y + bounds.top,
        button: 0, buttons: type === 'mouseup' ? 0 : 1, altKey,
    });
    Object.defineProperty(event, 'which', { value: 1 });
    map.querySelector('canvas').dispatchEvent(event);
}
const drag = (position, alt = false) => pointer('mousemove', position, alt);
const start = node => pointer('mousedown', node.renderedPosition());
const finish = position => pointer('mouseup', position);
const guides = () => [...map.querySelectorAll('.lv-alignment-guides g')].filter(g => g.style.display !== 'none');

function check(name, condition, actual) {
    if (!condition) throw new Error(`${name}: ${JSON.stringify(actual)}`);
    report.checks.push(name);
}
const near = (a, b) => Math.abs(a - b) < .001;

async function functional() {
    const devices = [
        node(1, 150, 150), node(2, 400, 350), node(3, 610, 200),
        node(4, 270, 150), node(6, 725, 415),
    ].map(device => ({ ...device, data: { ...device.data, status: 'up', iconUrl: '/device.svg', width: 36, height: 36 } }));
    const edges = [
        { id: 'link_1', source: '2', target: '6' },
        { id: 'link_2', source: '3', target: '6' },
        { id: 'link_3', source: '4', target: '2' },
        { id: 'link_4', source: '1', target: '6' },
    ].map(data => ({ data: { ...data, color: '#477aa9', width: 1, enabled: true } }));
    const fixture = graph(devices.concat(edges), { spacing: false }, true);
    const { cy } = fixture;
    const a = cy.$id('1'), b = cy.$id('2'), c = cy.$id('3'), pin = cy.$id('4');
    pin.lock();
    window.saveState('initial');
    await ready();
    const nativeEvents = [];
    const track = event => nativeEvents.push([event.type, event.target.id?.(), event.position]);
    cy.on('mousedown grabon position drag freeon', track);
    start(a);
    drag({ x: 396, y: 197 });
    await ready();
    cy.off('mousedown grabon position drag freeon', track);
    check('two guides and exact snapping', near(a.position('x'), 400) && near(a.position('y'), 200) && guides().length === 2,
        { position: a.position(), zoom: cy.zoom(), pan: cy.pan(), guides: guides().length, nativeEvents });
    const endpoint = cy.$id('link_4').sourceEndpoint();
    check('the renderer uses the corrected source position', Math.hypot(endpoint.x - 400, endpoint.y - 200) < 30, endpoint);
    check('one native position event per node', nativeEvents.filter(([type]) => type === 'position').length === 1, nativeEvents);
    for (const theme of ['light', 'dark']) {
        document.documentElement.dataset.theme = theme;
        await ready();
        const response = await fetch(`/screenshot/${theme}`);
        check(`${theme} theme guide`, response.ok && Boolean(getComputedStyle(guides()[0].firstChild).stroke));
    }
    document.documentElement.dataset.theme = 'light';
    drag({ x: 409, y: 209 });
    check('hysteresis', near(a.position('x'), 400), a.position());
    drag({ x: 415, y: 215 });
    check('release without accumulated offset', near(a.position('x'), 415), a.position());
    drag({ x: 397, y: 197 }, true);
    check('Alt bypass', near(a.position('x'), 397), a.position());
    drag({ x: 396, y: 197 });
    finish({ x: 396, y: 197 });
    await flushPendingDragSaves();
    check('overlay cleaned after drop', !guides().length);
    await window.undo();
    check('undo restores the original position', near(a.position('x'), 150) && near(a.position('y'), 150), a.position());
    await window.redo();
    check('redo restores the snapped position', near(a.position('x'), 400) && near(a.position('y'), 200), a.position());
    const magnet = document.querySelector('[data-alignment-setting="magnet"]');
    magnet.checked = false;
    magnet.dispatchEvent(new Event('change', { bubbles: true }));
    check('preference is stored for the current browser user', JSON.parse(localStorage.getItem(settingsKey)).magnet === false);
    start(a);
    drag({ x: 396, y: 244 });
    finish({ x: 396, y: 244 });
    start(a);
    drag({ x: 426, y: 267 });
    finish({ x: 426, y: 267 });
    await window.undo();
    check('rapid drops produce separate history entries', near(a.position('x'), 396) && near(a.position('y'), 244), a.position());
    await window.undo();
    check('magnet preference can be disabled without losing undo', near(a.position('x'), 400) && near(a.position('y'), 200), a.position());
    magnet.checked = true;
    magnet.dispatchEvent(new Event('change', { bubbles: true }));
    cy.autoungrabify(true);
    start(a);
    drag({ x: 478, y: 202 });
    finish({ x: 478, y: 202 });
    check('read-only graph cannot start dragging or show guides', near(a.position('x'), 400) && !guides().length);
    cy.autoungrabify(false);

    // Keep references apart so test drags always start on the intended node.
    b.position({ x: 600, y: 350 });
    a.position({ x: 150, y: 150 });
    cy.add(node(5, 154, 196)).hide();
    start(a);
    drag({ x: 158, y: 367 });
    check('hidden references are excluded', near(a.position('x'), 158), a.position());
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    finish({ x: 158, y: 367 });
    a.select(); c.select(); pin.select();
    const relative = { x: c.position('x') - a.position('x'), y: c.position('y') - a.position('y') };
    start(a);
    drag({ x: 371, y: 262 });
    check('multi-select keeps relative coordinates and excludes locked nodes',
        near(c.position('x') - a.position('x'), relative.x) && near(c.position('y') - a.position('y'), relative.y) &&
        near(pin.position('x'), 270), [a.position(), c.position(), pin.position()]);
    window.dispatchEvent(new Event('blur'));
    finish({ x: 371, y: 262 });
    check('blur restores move and removes guides', near(a.position('x'), 150) && near(c.position('x'), 610) && !guides().length);
    c.unselect(); pin.unselect();

    for (const zoom of [.5, 2]) {
        cy.viewport({ zoom, pan: { x: 20, y: 30 } });
        b.position({ x: 310, y: 230 });
        const target = b.renderedPosition();
        start(a);
        drag({ x: target.x - 4, y: target.y - 4 });
        check(`constant tolerance at zoom ${zoom}`, near(a.position('x'), 310), a.position());
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
        finish(target);
    }
    fixture.close();
    check('map cleanup', !map.querySelector('.lv-alignment-guides'));

    const group = graph([
        node('group_1', 0, 0, { isGroup: true }),
        node(1, 150, 150, { parent: 'group_1' }), node(2, 230, 150, { parent: 'group_1' }),
        node(3, 520, 200),
    ], { spacing: false }, false);
    await ready();
    const parent = group.cy.$id('group_1'), g1 = group.cy.$id('1'), g2 = group.cy.$id('2');
    start(parent);
    drag({ x: 515, y: 198 });
    check('compound move preserves child offsets', near(g2.position('x') - g1.position('x'), 80) &&
        near(parent.position('x'), 520) && near(parent.position('y'), 200),
    [parent.position(), g1.position(), g2.position()]);
    finish({ x: 515, y: 198 });
    await flushPendingDragSaves();
    group.close();

    const spacing = graph([
        node(1, 150, 300),
        node(2, 230, 300),
        node('shape_3', 120, 110, { isShape: true, shape_type: 'map_link', width: 80, height: 45 }),
    ], { spacing: true, grid: true }, false);
    await ready();
    const moving = spacing.cy.$id('shape_3');
    const left = spacing.cy.$id('1').boundingBox({ includeLabels: false, includeOverlays: false });
    const right = spacing.cy.$id('2').boundingBox({ includeLabels: false, includeOverlays: false });
    const shape = moving.boundingBox({ includeLabels: false, includeOverlays: false });
    const x = right.x2 + (right.x1 - left.x2) + (moving.position('x') - shape.x1);
    start(moving);
    drag({ x: x - 3, y: 301 });
    await ready();
    check('shape aligns with an equal edge gap', near(moving.position('x'), x) && near(moving.position('y'), 300)
        && guides().some(g => g.firstChild.classList.contains('is-spacing')), moving.position());
    drag({ x: 687, y: 484 }, true);
    check('Alt retains grid fallback', near(moving.position('x'), 675) && near(moving.position('y'), 475), moving.position());
    finish({ x: 687, y: 484 });
    await flushPendingDragSaves();
    spacing.close();
}

function topology(count) {
    const elements = [];
    let edgeId = 0;
    for (let i = 0; i < count; i++) {
        const x = 70 + i % 45 * 50, y = 55 + Math.floor(i / 45) * 55;
        elements.push(node(i + 1, x, y, { status: i % 19 ? 'up' : 'down', iconUrl: '/device.svg',
            width: 34 + i % 3 * 3, height: 34 + i % 3 * 3 }));
        for (const step of [1, 3, 11]) {
            if (i + step >= count || step === 11 && i % 2) continue;
            elements.push({ data: {
                id: `link_${++edgeId}`, source: String(i + 1), target: String(i + step + 1),
                srcIface: '100GE1/0/1', tgtIface: '100GE1/0/2', width: 1, enabled: true,
            } });
        }
    }
    return elements;
}

async function monitoring(cy) {
    let update, loaded;
    const ready = new Promise(resolve => { loaded = resolve; });
    const fetch = window.fetch;
    const ids = cy.edges().filter((edge, index) => index % 4 === 0)
        .map(edge => Number(edge.id().slice(5)));
    const readings = index => ids.map(id => ({
        interface_id: id,
        metrics: { state: 'up', observed_at: Date.now() / 1000, utilization: 17,
            rx_bps: (15 + index % 7) * 1e6 + id * 11000, tx_bps: (9 + index % 5) * 1e6 },
    }));
    window.socket = { on(name, callback) { if (name === 'snmp_metrics') update = callback; }, off() {} };
    window.fetch = (url, options) => url === '/api/map/1/snmp' ? Promise.resolve({
        ok: true, json: async () => {
            loaded();
            return { links: ids.map(id => ({ id, endpoints: { source: { enabled: true, interface_id: id, name: '100GE1/0/1' } } })),
                interfaces: readings(0), warning_percent: 60, critical_percent: 85, stale_seconds: 180 };
        },
    }) : fetch(url, options);
    localStorage.setItem('linkvision:link-utilization:1:1', JSON.stringify({ enabled: true, labels: 'traffic' }));
    const stop = initLinkUtilization(cy, 1);
    await ready;
    return {
        count: ids.length,
        update: index => update({ map_id: 1, interfaces: readings(index) }),
        close() { stop(); window.fetch = fetch; delete window.socket; },
    };
}

async function measure(count, selection, enabled) {
    const fixture = graph(topology(count), { guides: enabled, spacing: enabled, magnet: enabled }, true);
    const { cy } = fixture;
    const snmp = await monitoring(cy);
    cy.nodes().slice(0, selection).select();
    window.saveState('initial');
    await ready();
    const first = cy.$id('1');
    const origin = first.renderedPosition();
    if (selection) start(first);
    let events = 0, dom = 0;
    const positionEvent = () => events++;
    cy.on('position', 'node', positionEvent);
    const inputs = [], frames = [];
    const timings = window.alignmentTimings = { index: [], search: [], solve: [], overlay: [] };
    const longTasks = [];
    const observer = PerformanceObserver.supportedEntryTypes.includes('longtask')
        ? new PerformanceObserver(list => longTasks.push(...list.getEntries().map(entry => entry.duration))) : null;
    observer?.observe({ type: 'longtask' });
    let previous = await nextPaint();
    for (let i = 1; i <= 30; i++) {
        const before = performance.now();
        if (selection) drag({ x: origin.x + i * 5, y: origin.y + i * 3 });
        else cy.viewport({ zoom: 1 + .16 * Math.sin(i / 6), pan: { x: -i * 3, y: -i } });
        inputs.push(performance.now() - before);
        if (i % 6 === 0) snmp.update(i);
        if (i % 10 === 0) dom = Math.max(dom, map.getElementsByTagName('*').length);
        const now = await nextPaint();
        frames.push(now - previous);
        previous = now;
    }
    cy.off('position', 'node', positionEvent);
    if (observer) {
        longTasks.push(...observer.takeRecords().map(entry => entry.duration));
        observer.disconnect();
    }
    const dropStart = performance.now();
    if (selection) finish({ x: origin.x + 150, y: origin.y + 90 });
    const dropMs = selection ? performance.now() - dropStart : null;
    await flushPendingDragSaves();
    const totalTime = frames.reduce((sum, value) => sum + value, 0);
    const row = {
        count, selection, enabled, edges: cy.edges().length, monitored: snmp.count, events, dom,
        fps: frames.length * 1000 / totalTime, slowFrames: frames.filter(ms => ms >= 50).length,
        input: stats(inputs), frame: stats(frames), dropMs,
        longTasks: observer ? longTasks : null,
        alignment: Object.fromEntries(Object.entries(timings).map(([name, values]) => [name, values.length ? stats(values) : null])),
        jsHeapBytes: performance.memory?.usedJSHeapSize ?? null,
    };
    delete window.alignmentTimings;
    snmp.close();
    fixture.close();
    await ready();
    return row;
}

(async () => {
    try {
        if (mode === 'after') await functional();
        const counts = window.quick ? [100] : [100, 400, 1000, 2000];
        for (const count of counts) {
            for (const enabled of mode === 'after' ? [false, true] : [false]) {
                for (const selection of [0, 1, 10, 50]) {
                    if (selection <= count) report.runs.push(await measure(count, selection, enabled));
                }
            }
        }
    } catch (error) {
        report.error = error.stack || String(error);
    }
    document.querySelector('#result').textContent = JSON.stringify(report);
    await fetch('/report', { method: 'POST', body: JSON.stringify(report) });
})();
