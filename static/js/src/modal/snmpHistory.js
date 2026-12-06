/** Preserve missing measurements when drawing aggregated interface history. */
export function metricHistoryItems(points, fields, mode, maxGapMs) {
    const items = [];
    let previous = null;
    for (const point of points) {
        const timestamp = new Date(point.timestamp).getTime();
        if (previous && timestamp - new Date(previous.end).getTime() > maxGapMs) {
            items.push({timestamp:new Date((new Date(previous.end).getTime()+timestamp)/2).toISOString()});
        }
        const item = {timestamp:point.timestamp};
        const partial = fields.some(field => (point.metrics[field]?.count || 0) < point.samples);
        if (partial) items.push({timestamp:new Date(timestamp-1).toISOString()});
        fields.forEach((field,index) => {
            item[`v${index}`] = point.metrics[field]?.[mode === 'errors' || mode === 'discards' ? 'total' : 'avg'];
            item[`peak${index}`] = point.metrics[field]?.max;
        });
        items.push(item);
        if (partial) items.push({timestamp:new Date(timestamp+1).toISOString()});
        previous = point;
    }
    return items;
}
