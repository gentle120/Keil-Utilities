# Third-party notices for Keil Utilities

Keil Utilities's own license is in the top-level `LICENSE` file (`LICENSE.txt` in the VSIX). The files in this directory contain the licenses and attribution for third-party material. npm versions below are from `package-lock.json`.

## Source and bundled assets

| Component | Source or distribution | License and notice |
| --- | --- | --- |
| EIDE | [github0null/eide](https://github.com/github0null/eide) | [MIT](EIDE-MIT.txt) |
| Zephyr IDE | [mylonics/zephyr-ide](https://github.com/mylonics/zephyr-ide); selected webview code and styles adapted for Keil Utilities | [Apache-2.0](Zephyr-IDE-Apache-2.0.txt) |
| Lit (`lit` 3.3.3, `lit-html` 3.3.3, `lit-element` 4.2.2, and `@lit/reactive-element` 2.1.2) | [Lit](https://github.com/lit/lit); included in the webview JavaScript bundles | [BSD-3-Clause](Lit-BSD-3-Clause.txt) |
| VS Code Codicons (`@vscode/codicons` 0.0.45) | [Microsoft and contributors](https://github.com/microsoft/vscode-codicons); `codicon.ttf` and `codicon.css` copied unmodified from the npm release | [CC BY 4.0](VS-Code-Codicons-CC-BY-4.0.txt) for icon art, including the upstream attribution for Jason Long's Git Logo under CC BY 3.0; [MIT](VS-Code-Codicons-MIT.txt) for code and styles |

## Extension host dependencies

| Package | Upstream source | License and notice |
| --- | --- | --- |
| `iconv-lite` 0.7.0 | [pillarjs/iconv-lite](https://github.com/pillarjs/iconv-lite) | [MIT](iconv-lite-MIT.txt) |
| `jsonc-parser` 3.3.1 | [microsoft/node-jsonc-parser](https://github.com/microsoft/node-jsonc-parser) | [MIT](jsonc-parser-MIT.txt) |
| `safer-buffer` 2.1.2 | [ChALkeR/safer-buffer](https://github.com/ChALkeR/safer-buffer); dependency of `iconv-lite` | [MIT](safer-buffer-MIT.txt) |
| `saxes` 6.0.0 | [Upstream v6.0.0 license](https://github.com/lddubeau/saxes/blob/v6.0.0/LICENSE); the npm package omits this file | [ISC and upstream notices](saxes-ISC.txt) |
| `xmlchars` 2.2.0 | [lddubeau/xmlchars](https://github.com/lddubeau/xmlchars); dependency of `saxes` | [MIT](xmlchars-MIT.txt) |
