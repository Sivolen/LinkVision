const interfacePrefixes = {
    fastethernet: 'Fa',
    gigabitethernet: 'Gi',
    xgigabitethernet: 'XGi',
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

export function formatLinkPorts(source, target, sourceName, targetName) {
    return [sourceName?.trim() || shortInterfaceName(source), targetName?.trim() || shortInterfaceName(target)]
        .filter(Boolean).join(' ↔ ');
}

export function linkDisplayName(source, target, sourceName, targetName, legacyName) {
    if (!sourceName?.trim() && !targetName?.trim() && legacyName?.trim()) return legacyName.trim();
    return formatLinkPorts(source, target, sourceName, targetName);
}

export function visibleLinkName(edge) {
    const name = edge.data('display_name');
    const sourceName = edge.data('source_display_name'), targetName = edge.data('target_display_name');
    const source = edge.data('srcIface') || '', target = edge.data('tgtIface') || '';
    const stored = edge.data('label') || '';
    const pair = stored.split('↔').map(part => part.trim());
    if (sourceName?.trim() || targetName?.trim()) {
        const reversed = source === target
            ? edge.source?.().position('x') > edge.target?.().position('x')
            : pair.length === 2 && pair[0] === target && pair[1] === source;
        return reversed ? formatLinkPorts(target, source, targetName, sourceName)
            : formatLinkPorts(source, target, sourceName, targetName);
    }
    if (name?.trim()) return name.trim();
    const ports = [source, target].filter(Boolean);
    if (stored) {
        const matches = pair.length === ports.length && (ports.every((port, i) => port === pair[i])
            || ports.every((port, i) => port === pair[pair.length - 1 - i]));
        if (matches || !ports.length && pair.length === 2) return pair.map(shortInterfaceName).join(' ↔ ');
        return stored;
    }
    return ports.map(shortInterfaceName).join(' ↔ ');
}
