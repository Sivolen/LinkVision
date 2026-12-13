export function zeroStateTopology(count) {
    const nodes = [], edges = [];
    const size = 20;
    for (let i = 0; i < count; i++) {
        const site = Math.floor(i / size), offset = i % size;
        const id = 'node-' + i;
        nodes.push({ id, w: 40 + i % 5 * 4, h: 38 + i % 3 * 5 });
        const link = (peer, speed) => edges.push({ source: 'node-' + peer, target: id, speed });
        if (offset === 0) {
            if (site % 5) link(i - size, 1e11);
            if (site % 5 === 4) link(i - 4 * size, 4e10);
        } else if (offset < 4) {
            link(i - offset, 1e10);
            if (offset === 3 && site % 3 === 0) link(i - 2, 1e10);
        } else {
            link(i - offset + 1 + (offset % 3), 1e9);
            if (offset % 4 === 0) link(i - offset + 1 + ((offset + 1) % 3), 1e9);
        }
    }
    return { nodes, edges };
}
