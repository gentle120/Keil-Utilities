import { randomBytes } from 'crypto';

export interface WebviewAssets {
    cspSource: string;
    script: string;
    styles: string[];
    title: string;
    bodyClass?: string;
    /** URI of the staged codicon stylesheet (out/webview/assets/codicon.css). */
    codicon?: string;
    /** Merged host text bundle injected as JSON for the webview `panelText`. */
    messages?: Record<string, string>;
    /** VS Code language id, used for the document lang attribute. */
    language?: string;
}

/** Minimal document shell: the webview owns its DOM, the host only supplies
 *  resource URIs, a nonce and a strict CSP. The bundled entry is an IIFE, so the
 *  script is classic (no module loader). The optional codicon stylesheet and the
 *  injected text bundle share the same nonce/CSP as everything else. */
export function webviewDocument(assets: WebviewAssets): string {
    const nonce = randomBytes(16).toString('hex');
    const links = assets.styles.map(style => `    <link rel="stylesheet" href="${style}">`).join('\n');
    const codicon = assets.codicon
        ? `\n    <link rel="stylesheet" href="${assets.codicon}" id="vscode-codicon-stylesheet">`
        : '';
    // Escape `<` so a `</script>` inside any string cannot close the data block.
    const messages = assets.messages
        ? `\n    <script type="application/json" id="ku-messages" nonce="${nonce}">${JSON.stringify(assets.messages).replace(/</g, '\\u003c')}</script>`
        : '';
    const lang = (assets.language ?? 'en').replace(/[^a-zA-Z-]/g, '') || 'en';
    return `<!DOCTYPE html>
<html lang="${lang}">
<head>
    <meta charset="UTF-8">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${assets.cspSource} data:; style-src ${assets.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}'; font-src ${assets.cspSource};">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>${assets.title}</title>
${links}${codicon}
</head>
<body class="${assets.bodyClass ?? ''}">
    <div id="root"></div>${messages}
    <script nonce="${nonce}" src="${assets.script}"></script>
</body>
</html>`;
}
