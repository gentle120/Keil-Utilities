export interface WebviewApi {
    postMessage(message: unknown): void;
    getState(): unknown;
    setState(state: unknown): void;
}

declare function acquireVsCodeApi(): WebviewApi;

/** The API is only available inside a VS Code webview. */
export const vscode: WebviewApi = acquireVsCodeApi();

export function post(message: unknown): void {
    vscode.postMessage(message);
}

export function element<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string): HTMLElementTagNameMap[K] {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
}

export function clear(node: Element): void {
    while (node.firstChild) node.removeChild(node.firstChild);
}

export function append(parent: Element, ...children: (Node | string | undefined | false)[]): void {
    for (const child of children) {
        if (child === undefined || child === false) continue;
        parent.appendChild(typeof child === 'string' ? document.createTextNode(child) : child);
    }
}

export const format = {
    bytes(value: number): string {
        if (!Number.isFinite(value)) return '—';
        if (value < 1024) return `${value} B`;
        if (value < 1024 * 1024) return `${(value / 1024).toFixed(value < 10240 ? 2 : 1)} KB`;
        return `${(value / (1024 * 1024)).toFixed(2)} MB`;
    },
    percent(part: number, total: number | undefined): string {
        if (!total || !Number.isFinite(total) || total <= 0) return '—';
        return `${Math.round((part / total) * 1000) / 10}%`;
    },
    duration(ms: number | undefined): string {
        if (ms === undefined || !Number.isFinite(ms)) return '—';
        if (ms < 1000) return `${Math.round(ms)} ms`;
        if (ms < 60000) return `${(ms / 1000).toFixed(ms < 10000 ? 2 : 1)} s`;
        const minutes = Math.floor(ms / 60000);
        return `${minutes} min ${Math.round((ms % 60000) / 1000)} s`;
    },
    delta(value: number | undefined): { text: string; tone: 'up' | 'down' | 'flat' } | undefined {
        if (value === undefined || !Number.isFinite(value)) return;
        if (value === 0) return { text: '±0', tone: 'flat' };
        return value > 0
            ? { text: `+${format.bytes(value)}`, tone: 'up' }
            : { text: `-${format.bytes(-value)}`, tone: 'down' };
    },
    date(value: number | undefined): string {
        if (!value) return '—';
        const date = new Date(value);
        return date.toLocaleString(undefined, { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
    }
};

/** Localize a value; the host sends `zh-cn` or `en`. */
export function localize(language: string | undefined, zh: string, en: string): string {
    return language === 'zh-cn' ? zh : en;
}
