export function engineeringFixture() {
    const nodes = [], edges = [], groups = [];
    const add = (id, type = 'switch') => {
        const index = nodes.length;
        nodes.push({ id, name: id, type, x: (index * 137 % 17) * 90, y: (index * 83 % 13) * 85,
            w: 44, h: 40, iconW: 44, iconH: 40, label: { x: 0, y: 41, w: 100, h: 34 }, visible: true });
        return id;
    };
    const link = (source, target) => edges.push({ id: String(edges.length), source, target });
    const core = ['M-01', 'M-02'].map(id => add(id));
    link(...core);
    link(...core); // two physical links, one topological adjacency
    const distribution = [], access = [], endpoints = [];
    for (let i = 0; i < 3; i++) {
        const dist = add('D-' + i); distribution.push(dist);
        for (const uplink of core) link(uplink, dist);
        for (let j = 0; j < 2; j++) {
            const sw = add('A-' + i + '-' + j); access.push(sw); link(dist, sw);
            for (let k = 0; k < 2; k++) {
                const endpoint = add('Host-' + i + '-' + j + '-' + k, 'computer');
                endpoints.push(endpoint); link(sw, endpoint);
            }
        }
    }
    const ring = Array.from({ length: 6 }, (_, i) => add('Ring-' + i));
    const branches = [];
    ring.forEach((id, i) => {
        link(id, ring[(i + 1) % ring.length]);
        for (let j = 0; j < 2; j++) {
            const branch = add('Branch-' + i + '-' + j); branches.push(branch); link(id, branch);
        }
    });
    const spines = ['Spine-1', 'Spine-2'].map(id => add(id));
    const leaves = Array.from({ length: 4 }, (_, i) => add('Leaf-' + i));
    for (const spine of spines) for (const leaf of leaves) link(spine, leaf);
    const chain = Array.from({ length: 5 }, (_, i) => add('Chain-' + i));
    chain.slice(1).forEach((id, i) => link(chain[i], id));
    const isolated = Array.from({ length: 15 }, (_, i) => add('Isolated-' + i, 'computer'));
    return { topology: { nodes, edges, groups }, core, distribution, access, endpoints, ring, branches, spines, leaves, chain, isolated };
}
