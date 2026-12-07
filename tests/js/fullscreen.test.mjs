import assert from 'node:assert/strict';

const storage = new Map();
const classes = new Set();
const root = {
    classList: { toggle(name, enabled) { enabled ? classes.add(name) : classes.delete(name); } },
    async requestFullscreen() {
        nativeRequests++;
        if (rejectNative) throw new Error('Fullscreen denied');
        document.fullscreenElement = root;
        document.dispatchEvent(new Event('fullscreenchange'));
    }
};
const exitButton=Object.assign(new EventTarget(),{style:{}});
const mouseExit=()=>exitButton.dispatchEvent(new Event('click'));
const shell = new EventTarget();
Object.assign(shell, {
    documentElement: root,
    fullscreenElement: null,
    getElementById: id => id==='exitFullscreenBtn'?exitButton:null,
    querySelector: () => null,
    querySelectorAll: () => [],
    async exitFullscreen() {
        this.fullscreenElement = null;
        this.dispatchEvent(new Event('fullscreenchange'));
    }
});
globalThis.document = shell;
globalThis.window = Object.assign(new EventTarget(), { location: { pathname: '/map/7' } });
globalThis.sessionStorage = {
    setItem: (key, value) => storage.set(key, value),
    getItem: key => storage.get(key),
    removeItem: key => storage.delete(key)
};
globalThis.requestAnimationFrame = () => 1;
globalThis.cancelAnimationFrame = () => {};
let nativeRequests = 0, rejectNative = false;
const { initFullscreen, cleanup } = await import('../../static/js/src/map/fullscreen.js');
const presenting = () => classes.has('map-presentation');
function key({ target = null, ...options } = {}) {
    const event = new Event('keydown', { cancelable: true });
    Object.defineProperty(event, 'target', { value: target });
    Object.assign(event, { code: 'KeyF', key: 'f', ...options });
    document.dispatchEvent(event);
    return event.defaultPrevented;
}

initFullscreen();
assert.equal(presenting(), false);
assert.equal(key({ target: { isContentEditable: true } }), false);
assert.equal(key({ ctrlKey: true }), false);
assert.equal(nativeRequests, 0);
assert.equal(key(), true);
await Promise.resolve();
assert.equal(presenting(), true);
assert.equal(document.fullscreenElement, root);

window.dispatchEvent(new Event('linkvision:before-auto-reload'));
await document.exitFullscreen();
cleanup();
initFullscreen();
assert.equal(presenting(), true, 'auto-reload restores the map presentation');
assert.equal(nativeRequests, 1, 'automatic restore must not request native fullscreen');
assert.equal(key(), true);
await Promise.resolve();
assert.equal(nativeRequests, 2, 'F can regain native fullscreen after reload');
await document.exitFullscreen();
assert.equal(presenting(), false, 'native Escape behavior clears the saved presentation');
cleanup();
initFullscreen();
assert.equal(presenting(), false);
key();await Promise.resolve();
assert.equal(document.fullscreenElement,root);
mouseExit();await Promise.resolve();
assert.equal(presenting(),false,'Mouse exit clears the map layout in native fullscreen');
assert.equal(document.fullscreenElement,null);
assert.equal(storage.has('linkvision:map-presentation'),false);

rejectNative = true;
key();
await Promise.resolve();
assert.equal(presenting(), true, 'denial leaves a usable browser-viewport presentation');
cleanup();
window.location.pathname = '/map/8';
initFullscreen();
assert.equal(presenting(), false, 'presentation is scoped to the map in this tab');
cleanup();
window.location.pathname = '/map/7';
initFullscreen();
assert.equal(presenting(), true);
mouseExit();await Promise.resolve();
assert.equal(presenting(),false,'Mouse exits a restored presentation without native fullscreen');
assert.equal(exitButton.style.display,'none');
assert.equal(storage.has('linkvision:map-presentation'),false);
cleanup();
initFullscreen();
assert.equal(presenting(),false,'Mouse exit is preserved across subsequent initialization');
key();await Promise.resolve();
mouseExit();await Promise.resolve();
assert.equal(presenting(),false,'Mouse exits even when the browser denied native fullscreen');
key();await Promise.resolve();
key({ code: 'Escape', key: 'Escape' });
assert.equal(presenting(), false);
cleanup();
assert.equal(key(), false, 'cleanup removes the shortcut');
storage.set('linkvision:map-presentation','/map/7');
mouseExit();
assert.equal(storage.has('linkvision:map-presentation'),true,'Cleanup removes the mouse listener too');

console.log('Fullscreen: keyboard, auto-reload, native exit and browser fallback passed');
