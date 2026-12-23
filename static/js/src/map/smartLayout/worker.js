import { generateCandidates } from './candidates.js';
import { createHierarchy, mesh } from './engines.js';
import ELK from 'elkjs/lib/elk-api.js';

let hierarchy, elk, failure;
function elkEngine() {
    if (!elk) {
        const url = new URL('layout-elk.min.js', self.location.href);
        url.search = self.location.search;
        const worker = new Worker(url);
        failure = new Promise((_, reject) => {
            worker.addEventListener('error', event => {
                event.preventDefault();
                reject(new Error('ELK worker failed to load or execute'));
            }, { once: true });
        });
        elk = new ELK({ workerFactory: () => worker, algorithms: ['layered', 'stress'] });
    }
    return elk;
}
function elkLayout(...args) {
    if (!hierarchy) {
        const solve = createHierarchy(elkEngine());
        hierarchy = (...input) => Promise.race([solve(...input), failure]);
    }
    return hierarchy(...args);
}

self.onmessage = async ({ data }) => {
    try {
        const { alternatives, reportProgress, ...request } = data;
        let previous = -1;
        const report = fraction => {
            const progress = Math.floor(fraction * 100);
            if (!reportProgress || progress === previous) return;
            previous = progress;
            self.postMessage({ progress });
        };
        self.postMessage(await generateCandidates(request, alternatives, { hierarchy: elkLayout, mesh,
            stress: graph => {
                const engine = elkEngine();
                return Promise.race([engine.layout(graph), failure]);
            } }, report));
    } catch (error) {
        self.postMessage({ error: error.message || 'calculation-failed' });
    }
};
