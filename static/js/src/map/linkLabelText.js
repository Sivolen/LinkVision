const interfacePrefixes = {
    fastethernet: 'Fa',
    gigabitethernet: 'Gi',
    tengigabitethernet: 'Te',
    twentyfivegigabitethernet: 'Twe',
    fortygigabitethernet: 'Fo',
    hundredgigabitethernet: 'Hu',
    ethernet: 'Eth',
    portchannel: 'Po',
};

const interfacePattern = new RegExp(
    '^(' + Object.keys(interfacePrefixes).map(prefix => prefix.replace('gigabit', '-?gigabit')).join('|') + ')[ ]*(\\d+(?:[/.:]\\d+)*)$', 'i');

export function shortInterfaceName(name) {
    return name.trim().replace(interfacePattern, (_, prefix, port) => interfacePrefixes[prefix.toLowerCase().replaceAll('-', '')] + port);
}

export function visibleLinkName(edge) {
    const name = edge.data('display_name');
    if (name?.trim()) return name.trim();
    const source = edge.data('srcIface') || '', target = edge.data('tgtIface') || '';
    const stored = edge.data('label') || '';
    const pair = stored.split('↔').map(part => part.trim());
    const ports = [source, target].filter(Boolean);
    if (stored) {
        const matches = pair.length === ports.length && (ports.every((port, i) => port === pair[i])
            || ports.every((port, i) => port === pair[pair.length - 1 - i]));
        if (matches || !ports.length && pair.length === 2) return pair.map(shortInterfaceName).join(' ↔ ');
        return stored;
    }
    return ports.map(shortInterfaceName).join(' ↔ ');
}
