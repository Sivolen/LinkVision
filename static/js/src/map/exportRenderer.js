import { exportSize } from './exportGeometry.js';

// renderTo() uses the live viewport extent and layered texture cache even with
// a forced transform. png() draws elements directly, including offscreen ones.
export async function renderExportGraph(ctx, cy, bounds, scale, full) {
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
}
