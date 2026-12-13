import { vscode } from './webview.js';

interface Positions {
    selected?: string;
    offsets?: Record<string, number>;
}

/** The inline workbench shares one scrolling element across all its tabs. */
export class PagePosition {
    private readonly saved = (vscode.getState() ?? {}) as Positions;
    private readonly offsets = this.saved.offsets ?? {};
    private frame?: number;
    private restoring = false;
    private selected = this.saved.selected;

    constructor(private readonly host: HTMLElement) {}

    get initial() { return this.saved.selected; }

    connect() { this.host.addEventListener('scroll', this.onScroll, true); }

    disconnect() {
        this.host.removeEventListener('scroll', this.onScroll, true);
        if (this.frame !== undefined) cancelAnimationFrame(this.frame);
    }

    private readonly onScroll = (event: Event) => {
        if (this.restoring || !this.selected || !(event.target instanceof HTMLElement) ||
            !event.target.classList.contains('ku-content')) return;
        this.offsets[this.selected] = event.target.scrollTop;
        this.persist();
    };

    private persist() {
        vscode.setState({ selected: this.selected, offsets: this.offsets });
    }

    select(id: string) {
        const pane = this.host.querySelector('.ku-content');
        if (this.selected && this.selected !== id && pane && !this.restoring) this.offsets[this.selected] = pane.scrollTop;
        this.selected = id;
        this.persist();
        this.restoring = true;
        if (this.frame !== undefined) cancelAnimationFrame(this.frame);
        this.frame = requestAnimationFrame(() => {
            const content = this.host.querySelector('.ku-content');
            if (content) content.scrollTop = this.offsets[id] ?? 0;
            this.restoring = false;
        });
    }
}
