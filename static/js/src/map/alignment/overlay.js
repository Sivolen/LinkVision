const SVG = 'http://www.w3.org/2000/svg';

export function createAlignmentOverlay(container) {
    const doc = container.ownerDocument;
    const svg = doc.createElementNS(SVG, 'svg');
    svg.setAttribute('class', 'lv-alignment-guides');
    svg.setAttribute('aria-hidden', 'true');
    const slots = Array.from({ length: 4 }, () => {
        const group = doc.createElementNS(SVG, 'g');
        const line = doc.createElementNS(SVG, 'path');
        const label = doc.createElementNS(SVG, 'text');
        group.append(line, label);
        svg.append(group);
        return { group, line, label };
    });
    const format = new Intl.NumberFormat(doc.documentElement.lang || 'ru', { maximumFractionDigits: 1 });
    container.append(svg);
    let frame = 0, pending, last = '';
    function render() {
        frame = 0;
        const { segments, zoom, pan } = pending;
        const signature = JSON.stringify(pending);
        if (signature === last) return;
        last = signature;
        slots.forEach(({ group, line, label }, index) => {
            const segment = segments[index];
            group.style.display = segment ? '' : 'none';
            if (!segment) return;
            const { axis, gap } = segment;
            const horizontal = axis === 'x';
            const cross = horizontal ? 'y' : 'x';
            const start = segment.start * zoom + pan[axis];
            const end = segment.end * zoom + pan[axis];
            const at = segment.at * zoom + pan[cross];
            const point = (main, other) => horizontal ? `${main} ${other}` : `${other} ${main}`;
            let path = `M${point(start, at)} L${point(end, at)}`;
            if (gap != null) {
                for (const edge of [start, end]) {
                    path += ` M${point(edge, at - 3)} L${point(edge, at + 3)}`;
                }
            }
            line.setAttribute('d', path);
            line.classList.toggle('is-spacing', gap != null);
            label.textContent = gap != null && end - start >= 18 ? format.format(gap) : '';
            const middle = (start + end) / 2;
            label.setAttribute('x', horizontal ? middle : at - 9);
            label.setAttribute('y', horizontal ? at - 4 : middle + 3);
        });
    }
    return {
        draw(segments, zoom, pan) {
            pending = { segments, zoom, pan };
            if (!frame) frame = requestAnimationFrame(render);
        },
        remove() {
            cancelAnimationFrame(frame);
            svg.remove();
        },
    };
}
