import { randomBytes } from 'crypto';

export interface WebviewAssets {
    cspSource: string;
    script: string;
    styles: string[];
    title: string;
    bodyClass?: string;
}

/** Minimal document shell: the webview owns its DOM, the host only supplies
 *  resource URIs, a nonce and a strict CSP. */
export function webviewDocument(assets: WebviewAssets): string {
    const nonce = randomBytes(16).toString('hex');
    const links = assets.styles.map(style => `    <link rel="stylesheet" href="${style}">`).join('\n');
    return `<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${assets.cspSource} data:; style-src ${assets.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}'; font-src ${assets.cspSource};">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>${assets.title}</title>
${links}
</head>
<body class="${assets.bodyClass ?? ''}">
    <div id="root" role="main"></div>
    <script type="module" nonce="${nonce}" src="${assets.script}"></script>
</body>
</html>`;
}
