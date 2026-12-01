// Limits include room for Canvas encoding and the preview image in memory.
export function fullMapScale(width, height, quality) {
    // Graph units are unbounded. Fit the standard image before applying the
    // quality multiplier, independently of the user's viewport or screen size.
    if (![width, height].every(Number.isFinite) || width <= 0 || height <= 0
        || ![1, 2, 4].includes(quality)) throw new Error('export-size');
    const requested = Math.min(1, 2048 / Math.max(width, height)) * quality;
    // Reserve room for rounding each side up to a whole pixel.
    const memoryScale = Math.sqrt(23900000 / (width * height));
    return Math.min(requested, memoryScale);
}

export function exportSize(width, height, scale) {
    const w = Math.ceil(width * scale), h = Math.ceil(height * scale);
    if (![w, h, scale].every(Number.isFinite) || w <= 0 || h <= 0
        || scale <= 0 || w > 16384 || h > 16384 || w * h > 24000000) {
        throw new Error('export-size');
    }
    return { width: w, height: h };
}

export function selectionRect(start, end) {
    return { x: Math.min(start.x, end.x), y: Math.min(start.y, end.y),
        width: Math.abs(start.x - end.x), height: Math.abs(start.y - end.y) };
}

export function exportFilename(name, kind, date = new Date()) {
    const pad = n => String(n).padStart(2, '0');
    const safe = String(name || 'Map').replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').slice(0, 100);
    return `LinkVision_${safe}_${kind}_${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}_${pad(date.getHours())}-${pad(date.getMinutes())}.png`;
}
