import { ChildProcess, execFile } from 'child_process';
import { join } from 'path';

export const truncatedOutputMarker = '\n[... output truncated ...]\n';

export class BoundedText {
    private head = '';
    private tail: string[] = [];
    private tailLength = 0;
    private totalLength = 0;

    constructor(private readonly limit: number, private readonly headLimit = 0) {}

    append(text: string): void {
        this.totalLength += text.length;
        const headSpace = this.headLimit - this.head.length;
        if (headSpace > 0) {
            this.head += text.slice(0, headSpace);
            text = text.slice(headSpace);
        }
        const tailLimit = this.limit - this.headLimit;
        if (!text || !tailLimit) return;
        if (text.length >= tailLimit) {
            this.tail = [text.slice(-tailLimit)];
            this.tailLength = tailLimit;
            return;
        }
        const last = this.tail.length - 1;
        if (last >= 0 && this.tail[last].length + text.length <= 16384) this.tail[last] += text;
        else this.tail.push(text);
        this.tailLength += text.length;
        while (this.tailLength > tailLimit) {
            const excess = this.tailLength - tailLimit;
            const first = this.tail[0];
            if (first.length <= excess) {
                this.tail.shift();
                this.tailLength -= first.length;
            } else {
                this.tail[0] = first.slice(excess);
                this.tailLength -= excess;
            }
        }
    }

    get truncated(): boolean { return this.totalLength > this.limit; }

    toString(): string {
        const tail = this.tail.join('');
        if (!this.truncated) return this.head + tail;
        return this.head.replace(/[\ud800-\udbff]$/, '') + truncatedOutputMarker + tail.replace(/^[\udc00-\udfff]/, '');
    }
}

export class BoundedOutputLines {
    private partial = '';

    constructor(private readonly output: (line: string) => void, private readonly limit = 16384) {}

    write(text: string): void {
        text = text.replaceAll('\x07', '');
        const breaks = /\r\n|\r|\n/g;
        let start = 0;
        for (let match = breaks.exec(text); match; match = breaks.exec(text)) {
            this.append(text.slice(start, match.index));
            this.flush();
            start = match.index + match[0].length;
        }
        this.append(text.slice(start));
    }

    flush(): void {
        const line = this.partial;
        this.partial = '';
        if (line) this.output(line);
    }

    private append(text: string): void {
        while (text.length > this.limit - this.partial.length) {
            let count = this.limit - this.partial.length;
            if (/[\ud800-\udbff]/.test(text[count - 1] ?? '') && /[\udc00-\udfff]/.test(text[count] ?? '')) count--;
            const line = this.partial + text.slice(0, count);
            this.partial = '';
            text = text.slice(count);
            this.output(`${line} [continued]`);
        }
        this.partial += text;
    }
}

export function terminateProcessTree(child: ChildProcess, hasOwnProcessGroup = false): Promise<void> {
    if (!child.pid) return Promise.resolve();
    const kill = () => {
        if (child.exitCode === null && child.signalCode === null) {
            try { child.kill('SIGKILL'); } catch { /* Close remains the authority on process completion. */ }
        }
    };
    if (process.platform !== 'win32') {
        if (hasOwnProcessGroup) {
            try { process.kill(-child.pid, 'SIGKILL'); } catch { kill(); }
        } else {
            kill();
        }
        return Promise.resolve();
    }
    return new Promise(resolve => {
        try {
            execFile(join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe'),
                ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true, timeout: 10000 }, error => {
                    if (error) kill();
                    resolve();
                });
        } catch {
            kill();
            resolve();
        }
    });
}
