import { initNetworkDiscovery } from './map/networkDiscovery.js';
const stop = initNetworkDiscovery(null, null);
document.getElementById('networkDiscoveryCreate')?.addEventListener('click', () => {
    const modal = document.getElementById('snmpBatchModal');
    modal.querySelector('[data-network-mode="network"]').click();
    bootstrap.Modal.getOrCreateInstance(modal).show();
});
window.addEventListener('pagehide', stop, { once: true });
