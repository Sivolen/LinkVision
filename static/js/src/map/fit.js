// Fit may need a smaller zoom than the normal wheel limit on a large map.
// Lower only the required bound; keep renderer resolution and artwork intact.
export function allowViewportZoom(cy, target) {
    if (Number.isFinite(target) && target >= 1e-6 && typeof cy.minZoom === 'function' && target < cy.minZoom())
        cy.minZoom(target * 0.98);
}

export function fitMapContent(cy, elements = null, padding = 50) {
    const content = elements || cy.elements();
    const box = content.boundingBox({ includeLabels: true, includeOverlays: false });
    if (![box.w, box.h].every(Number.isFinite) || box.w <= 0 || box.h <= 0) return;
    const target = Math.min(Math.max(1, cy.width() - 2 * padding) / box.w,
        Math.max(1, cy.height() - 2 * padding) / box.h);
    allowViewportZoom(cy, target);
    cy.fit(content, padding);
}
