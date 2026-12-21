import { controlPosition } from '../linkGeometry.js';
import { topologyBounds } from './snapshot.js';

export function createPreview(canvas) {
    const context = canvas.getContext('2d');
    let scene, frame = 0, camera, drag, disposed;
    const images = new Map(), controller = new AbortController();
    const { signal } = controller;
    function schedule() {
        if (!frame && !disposed) frame = requestAnimationFrame(draw);
    }

    function fit() {
        if (!scene) return;
        const { x, y, w, h } = scene.area;
        const scale = Math.min(canvas.clientWidth / w, canvas.clientHeight / h, 2);
        camera = { scale, x: canvas.clientWidth / 2 - x * scale, y: canvas.clientHeight / 2 - y * scale };
        schedule();
    }

    function imageSource(url) {
        if (!url) return;
        if (!images.has(url)) {
            const image = new Image();
            image.addEventListener('load', schedule, { signal });
            image.src = url;
            images.set(url, image);
        }
        const image = images.get(url);
        return image.complete && image.naturalWidth ? image : undefined;
    }

    function draw() {
        frame = 0;
        if (!scene || !camera || disposed) return;
        const { clientWidth: w, clientHeight: h } = canvas, dpr = devicePixelRatio || 1;
        if (canvas.width !== Math.round(w * dpr)) canvas.width = Math.round(w * dpr);
        if (canvas.height !== Math.round(h * dpr)) canvas.height = Math.round(h * dpr);
        const css = getComputedStyle(canvas);
        const text = css.getPropertyValue('--text-primary').trim() || 'black';
        const surface = css.getPropertyValue('--bg-primary').trim() || 'white';
        const accent = css.getPropertyValue('--accent-color').trim() || 'steelblue';
        context.setTransform(dpr, 0, 0, dpr, 0, 0);
        context.clearRect(0, 0, w, h);
        context.fillStyle = surface;
        context.fillRect(0, 0, w, h);
        context.translate(camera.x, camera.y);
        context.scale(camera.scale, camera.scale);
        context.textAlign = 'center';
        context.textBaseline = 'middle';
        context.font = '600 11px system-ui';
        const point = item => scene.result?.positions[item.id] || scene.result?.groupBounds[item.id] || item;
        const label = (name, x, y, width, maxSize) => {
            if (!name || width * camera.scale < 24) return;
            const size = Math.min(maxSize, width * 0.9);
            context.fillStyle = text;
            context.fillText(name, x, y, size);
        };
        for (const original of scene.groups) {
            const group = scene.result?.groupBounds[original.id] || original;
            const { x, y, w, h } = group;
            context.fillStyle = original.color || accent;
            context.globalAlpha = 0.13;
            context.fillRect(x - w / 2, y - h / 2, w, h);
            context.globalAlpha = 0.62;
            context.strokeStyle = context.fillStyle;
            context.lineWidth = 1 / camera.scale;
            context.strokeRect(x - w / 2, y - h / 2, w, h);
            context.globalAlpha = 1;
            label(original.name, x, y - h / 2 + 8, w, w);
            if (scene.problemGroups.has(original.id)) {
                context.strokeStyle = accent;
                context.lineWidth = 2 / camera.scale;
                context.setLineDash([5 / camera.scale, 3 / camera.scale]);
                context.strokeRect(x - w / 2, y - h / 2, w, h);
                context.setLineDash([]);
            }
        }
        for (const item of scene.nodes) {
            if (!item.shape || item.portal) continue;
            const { x, y } = point(item);
            context.fillStyle = item.color || accent;
            context.globalAlpha = 0.12;
            context.fillRect(x - item.iconW / 2, y - item.iconH / 2, item.iconW, item.iconH);
            context.globalAlpha = 1;
        }
        for (const edge of scene.edges) {
            const source = point(scene.byId.get(edge.source)), target = point(scene.byId.get(edge.target));
            const route = scene.result?.routes?.[edge.id];
            const cleared = scene.result?.clearRoutes?.includes(edge.id);
            const manual = cleared ? null : edge.manual || (edge.curve?.length ? { mode: 'bezier', points: edge.curve } : null);
            context.beginPath();
            context.moveTo(source.x, source.y);
            if (route && (!edge.manual || edge.manual.origin === 'layout')) {
                for (const bend of route.slice(1, -1)) context.lineTo(bend.x, bend.y);
            } else if (manual?.points?.length) {
                const controls = manual.points.map(control => controlPosition(source, target, control));
                if (manual.mode === 'bezier') {
                    for (let i = 0; i < controls.length; i++) {
                        const a = controls[i], b = controls[i + 1];
                        context.quadraticCurveTo(a.x, a.y, b ? (a.x + b.x) / 2 : target.x, b ? (a.y + b.y) / 2 : target.y);
                    }
                } else for (const control of controls) context.lineTo(control.x, control.y);
            }
            context.lineTo(target.x, target.y);
            context.lineWidth = Math.max(0.7 / camera.scale, Number(edge.width) || 1);
            context.strokeStyle = edge.color || accent;
            context.globalAlpha = edge.enabled ? 0.76 : 0.32;
            context.setLineDash(edge.style === 'dashed' ? [6, 4] : edge.style === 'dotted' ? [2, 4] : []);
            context.stroke();
        }
        context.setLineDash([]);
        context.globalAlpha = 1;
        for (const item of scene.nodes) {
            if (item.shape && !item.portal) continue;
            const { x, y } = point(item);
            const visual = imageSource(item.icon);
            if (visual) context.drawImage(visual, x - item.iconW / 2, y - item.iconH / 2, item.iconW, item.iconH);
            else {
                context.fillStyle = item.color || accent;
                context.fillRect(x - item.iconW / 2, y - item.iconH / 2, item.iconW, item.iconH);
            }
            if (scene.backbone.has(item.id) || scene.ports.has(item.id)) {
                const backbone = scene.backbone.has(item.id);
                context.lineWidth = (backbone ? 2 : 1) / camera.scale;
                context.strokeStyle = accent;
                const margin = (backbone ? 3 : 1) / camera.scale;
                context.strokeRect(x - item.iconW / 2 - margin, y - item.iconH / 2 - margin,
                    item.iconW + margin * 2, item.iconH + margin * 2);
            }
            const labelW = item.label?.w || item.labelW;
            if (!labelW) continue;
            if (labelW * camera.scale < 24 || !item.name) continue;
            const labelX = x + (item.label?.x || 0);
            const labelY = y + (item.label?.y ?? item.iconH / 2 + 12);
            const labelH = item.label?.h || 16;
            context.fillStyle = surface;
            context.fillRect(labelX - labelW / 2, labelY - labelH / 2, labelW, labelH);
            label(item.name, labelX, labelY, labelW, labelW);
        }
    }

    const zoom = (factor, x, y) => {
        if (!camera) return;
        const scale = Math.min(20, Math.max(0.005, camera.scale * factor));
        camera.x = x - (x - camera.x) * scale / camera.scale;
        camera.y = y - (y - camera.y) * scale / camera.scale;
        camera.scale = scale;
        schedule();
    };
    canvas.addEventListener('wheel', event => {
        if (!camera) return;
        event.preventDefault();
        zoom(Math.exp(-event.deltaY * 0.0015), event.offsetX, event.offsetY);
    }, { passive: false, signal });
    canvas.addEventListener('pointerdown', event => {
        if (!camera || event.button !== 0) return;
        drag = { id: event.pointerId, x: event.clientX, y: event.clientY };
        canvas.setPointerCapture(event.pointerId);
    }, { signal });
    canvas.addEventListener('pointermove', event => {
        if (drag?.id !== event.pointerId) return;
        camera.x += event.clientX - drag.x; camera.y += event.clientY - drag.y;
        drag.x = event.clientX; drag.y = event.clientY;
        schedule();
    }, { signal });
    canvas.addEventListener('lostpointercapture', () => { drag = undefined; }, { signal });
    canvas.addEventListener('keydown', event => {
        if (!camera) return;
        const pan = { ArrowLeft: [35, 0], ArrowRight: [-35, 0], ArrowUp: [0, 35], ArrowDown: [0, -35] }[event.key];
        if (pan) { camera.x += pan[0]; camera.y += pan[1]; schedule(); }
        else if (['+', '-'].includes(event.key)) zoom(event.key === '+' ? 1.2 : 1 / 1.2, canvas.clientWidth / 2, canvas.clientHeight / 2);
        else return;
        event.preventDefault();
    }, { signal });
    const observer = new ResizeObserver(fit);
    observer.observe(canvas);
    const themeObserver = new MutationObserver(schedule);
    themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    return {
        present(topology, result, area = topologyBounds(topology, result), reset = true) {
            const nodes = topology.nodes.filter(item => item.visible), groups = topology.groups.filter(item => item.visible);
            const byId = new Map([...nodes, ...groups].map(item => [item.id, item]));
            const edges = topology.edges.filter(edge => byId.has(edge.source) && byId.has(edge.target));
            const problemGroups = new Set(result?.highlight ? [
                ...result.strategies.filter(entry => entry.fallback).map(entry => entry.scope),
                ...result.warnings.map(entry => entry.group),
            ] : []);
            const global = result?.highlight ? result.diagnostics?.global || [] : [];
            const backbone = new Set(global.flatMap(region => region.backbone.map(item => item.id)));
            const ports = new Set(global.flatMap(region => region.ports));
            scene = { nodes, groups, byId, edges, area, result, problemGroups, backbone, ports };
            if (reset) fit();
            else schedule();
        },
        fit,
        zoomBy(factor) {
            zoom(factor, canvas.clientWidth / 2, canvas.clientHeight / 2);
        },
        destroy() {
            disposed = true;
            cancelAnimationFrame(frame);
            controller.abort();
            observer.disconnect();
            themeObserver.disconnect();
            images.clear();
        },
    };
}
