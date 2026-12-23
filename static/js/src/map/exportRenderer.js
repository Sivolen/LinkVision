import { exportSize } from './exportGeometry.js';
import { detailLevel, linkLabelContent, linkLabelTypography, visibleLinkLabelCards } from './linkLabels.js';
import { linkLabelAngle } from './linkGeometry.js';

// renderTo() uses the live viewport extent and layered texture cache even with
// a forced transform. png() draws elements directly, including offscreen ones.
export async function renderExportGraph(ctx, cy, bounds, scale, full) {
    const liveCards = full ? null : visibleLinkLabelCards(cy);
    const box = full ? cy.elements().boundingBox() : null;
    const zoom = full ? 1 : cy.zoom();
    const imageScale = scale / zoom;
    const width = full ? Math.ceil(box.w) : cy.width();
    const height = full ? Math.ceil(box.h) : cy.height();
    const size = exportSize(width, height, imageScale);
    const blob = await cy.png({ full, scale: imageScale,
        maxWidth: size.width, maxHeight: size.height, output: 'blob-promise' });
    const bitmap = await createImageBitmap(blob);
    try {
        const pan = full ? { x: 0, y: 0 } : cy.pan();
        const x = full ? (box.x1 - bounds.x) * scale : -bounds.x * scale - pan.x * imageScale;
        const y = full ? (box.y1 - bounds.y) * scale : -bounds.y * scale - pan.y * imageScale;
        ctx.drawImage(bitmap, x, y);
    } finally {
        bitmap.close();
    }
    if (!cy.edges) return;
    ctx.save();
    ctx.setTransform(scale, 0, 0, scale, -bounds.x * scale, -bounds.y * scale);
    const colors = getComputedStyle(cy.container());
    const background = colors.getPropertyValue('--bg-primary').trim() || '#fff';
    const foreground = colors.getPropertyValue('--text-primary').trim() || '#222';
    const border = colors.getPropertyValue('--border-color').trim() || '#ccc';
    const secondary = colors.getPropertyValue('--text-secondary').trim() || foreground;
    const fontFamily = colors.getPropertyValue('--bs-font-sans-serif').trim() || 'sans-serif';
    const locale = document.documentElement.lang.startsWith('en') ? 'en' : 'ru';
    const level = full ? 3 : detailLevel(zoom);
    let mode = 'auto';
    let textSize = 12;
    let orientation = 'horizontal';
    try { mode = localStorage.getItem(`linkvision:link-labels:${window.currentUserId ?? 'anonymous'}`) || 'auto'; }
    catch { /* Export uses the default display mode. */ }
    try {
        textSize = Number(localStorage.getItem(`linkvision:link-labels:${window.currentUserId ?? 'anonymous'}:size`)) || 12;
        orientation = localStorage.getItem(`linkvision:link-labels:${window.currentUserId ?? 'anonymous'}:orientation`) || 'horizontal';
    } catch { /* Export uses the default display settings. */ }
    const entries = liveCards ?? cy.edges().map(edge => ({ edge }));
    for (const entry of entries) {
        const { edge } = entry;
        if (edge && !edge.visible()) continue;
        const point = edge ? edge.midpoint() : entry;
        // Live cards already come from the visible layer. Let the output
        // canvas clip their actual rotated bounds, including partial cards.
        if (!point || (edge && (point.x < bounds.x - 150 || point.x > bounds.x + bounds.width + 150
            || point.y < bounds.y - 30 || point.y > bounds.y + bounds.height + 30))) continue;
        const label = edge ? linkLabelContent(edge, level, mode, locale) : entry.content;
        if (!label) continue;
        const { font, detailFont } = edge ? linkLabelTypography(edge.data('font_size'), textSize) : entry;
        const portsFont = `600 ${font}px ${fontFamily}`;
        const metricFont = edge ? (label.ports ? detailFont : font) : entry.metricFont;
        const statsFont = `500 ${metricFont}px ${fontFamily}`;
        ctx.font = portsFont;
        const portsWidth = label.ports ? ctx.measureText(label.ports).width : 0;
        ctx.font = statsFont;
        const statsWidth = label.detail ? ctx.measureText(label.detail).width : 0;
        const width = entry.width ?? Math.min(290, Math.ceil(Math.max(portsWidth, statsWidth)) + 10);
        const portsHeight = label.ports ? font * 1.18 : 0;
        const statsHeight = label.detail ? metricFont * 1.18 : 0;
        const gap = portsHeight && statsHeight ? 1 : 0;
        const height = entry.height ?? portsHeight + gap + statsHeight + 4;
        ctx.save();
        ctx.translate(point.x, point.y);
        const angle = edge ? (orientation === 'line' ? linkLabelAngle(edge) : 0) : entry.angle;
        if (angle) ctx.rotate(angle);
        const x = -width / 2, y = -height / 2;
        ctx.fillStyle = background;
        ctx.strokeStyle = entry.border || (['critical', 'down'].includes(label.state)
            ? colors.getPropertyValue('--bs-danger').trim() || '#dc3545'
            : label.state === 'warning' ? colors.getPropertyValue('--bs-warning').trim() || '#ffc107' : border);
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.roundRect(x, y, width, height, 4);
        ctx.fill();
        ctx.stroke();
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        if (label.ports) {
            ctx.font = portsFont;
            ctx.fillStyle = foreground;
            ctx.fillText(label.ports, 0, y + 2 + portsHeight / 2);
        }
        if (label.detail) {
            ctx.font = statsFont;
            ctx.fillStyle = secondary;
            ctx.fillText(label.detail, 0, y + 2 + portsHeight + gap + statsHeight / 2);
        }
        ctx.restore();
    }
    ctx.restore();
}
