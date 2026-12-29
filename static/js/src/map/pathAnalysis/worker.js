import {analyze} from './engine.js';

self.onmessage = ({data}) => {
    const received = performance.timeOrigin+performance.now();
    try {
        const result = analyze(data);
        self.postMessage({...result,version:data.version,received});
    } catch (error) {
        self.postMessage({version:data.version,error:error.message});
    }
};
