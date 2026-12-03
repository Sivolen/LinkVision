// An isolated viewport/layer transaction. Never owns graph objects.
export class SavedViewSession {
    constructor(adapter) { this.adapter = adapter; this.sequence = 0; this.active = null; this.normal = null; }
    async select(load) {
        const sequence = ++this.sequence;
        const view = await load();
        if (sequence !== this.sequence) return false;
        if (!this.normal) this.normal = this.adapter.capture();
        this.adapter.temporary(true);
        await this.adapter.layers(view.visible_layer_ids, () => sequence === this.sequence);
        if (sequence !== this.sequence) return false;
        this.adapter.viewport(view);
        this.active = view;
        return true;
    }
    exit() {
        ++this.sequence;
        if (this.normal) {
            this.adapter.restoreLayers();
            this.adapter.viewport(this.normal);
        }
        this.adapter.temporary(false);
        this.normal = null; this.active = null;
    }
    dispose() { ++this.sequence; this.adapter.temporary(false); this.normal = null; this.active = null; }
}
