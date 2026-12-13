# Keil Utilities 构建报告 Implementation Plan

> 2026-12-13 已完成。下文为初版设计与测试示例，实际实现以本地 0.0.3 源码为准。

**Goal** 用户能直接看到没有源码行号的错误，并能确认内存数字来自哪次构建。

**Architecture** 沿用 `parseBuildLog → collectReportData → ReportData → Lit / Markdown`。报告单独携带工具消息与内存来源。现有构建流程负责认定快照归属，视图只展示判定结果。

**Tech Stack** TypeScript、Lit 3、Node.js 22.13+、`node:test`、Playwright Core、Edge、GitHub Actions。

**Spec** [下一轮改进方案 A1–A3](../specs/2026-12-13-keil-utility-roadmap.md)

## Global Constraints

- 面向 Windows x64、VS Code 1.89+，覆盖 ARM、C51、C251，文案提供中文和英文。
- µVision 工程仍是唯一事实来源。报告只读，不改 `.uvproj*`、编译选项、烧录路径或成功判定。
- `report/protocol.ts` 供宿主和 Webview 共用，不引入 Node.js 或 VS Code 依赖。保留 `reportId`、已投递快照和 `sourceDigest` 检查。
- 使用现有 6 个页签。保持原有 `messages` 摘要最多 12 条，每条最多 512 个字符。日志仍由现有流程裁剪。
- 下列三项可逐项验证与回退。B、C、D 独立排期。

---

## 文件分工

| 工作 | 生产代码 | 验证 |
| --- | --- | --- |
| A1 无位置消息 | 沿用 `src/buildLog.ts` 解析结果，`src/buildReportData.ts` 整理消息，`src/report/protocol.ts` 定义协议，`src/reportPanel.ts` 导出，`src/webview/report/pages/{overview,diagnostics}.ts` 与 `src/webview/report/report.css` 呈现，`src/webviewText.ts` 文案 | `test/report-capacity.test.cjs`、`test/report-panel.test.cjs`、`test/ui/report-smoke.cjs` |
| A2 来源 | `src/app/extensionHost.ts` 标记复用并统一 Map 入口，`src/buildReportData.ts` 判断来源，`src/report/protocol.ts` 声明字段，`src/reportPanel.ts` 导出，`src/webview/report/pages/{overview,memory,artifacts}.ts`、`src/webviewText.ts`、`src/strings.ts` 提示 | 上述三个文件及 `test/host-incremental-build-regression.cjs` |
| A3 界面回归 | `package.json` 拆分可复用脚本，`.github/workflows/ci.yml` 追加一步 | 本地脚本和 Windows CI 日志 |

### Task 1 · 把无位置错误送到诊断页

**输入与输出** `parseBuildLog(root: string, log: string): BuildReport` 已提供 `messages: string[]`。在 `ReportData` 增加可选的 `toolMessages?: ReportToolMessage[]`。保留现有可定位的 `ReportDiagnostic` 和编译单元索引。

- [x] 在 `test/report-capacity.test.cjs` 的 `reportFixture` 后加入以下用例。先运行 `npm run compile` 和 `node --test test/report-capacity.test.cjs`，当前缺少 `toolMessages`。

```js
test('reports unlocated linker messages without inventing source locations', async t => {
    const { root, input } = await reportFixture(t);
    for (const text of [
        'demo.axf: Error: L6218E: Undefined symbol missing (referred from main.o).',
        '*** ERROR L107: ADDRESS SPACE OVERFLOW\n    SPACE: DATA\n    LENGTH: 0008H'
    ]) {
        const log = `linking...\n${text}\n"demo.axf" - 1 Error(s), 0 Warning(s).`;
        const data = await collectReportData({ ...input, log, report: parseBuildLog(root, log) }, undefined);
        assert.deepEqual(data.toolMessages, [{ severity: 'error', message: text }]);
        assert.equal(data.diagnostics.length, 0);
        assert.equal(data.build.errors, 1);
    }
});
```

- [x] 在 `src/report/protocol.ts` 增加以下导出，在 `ReportData` 中声明 `toolMessages?: ReportToolMessage[]`。`src/buildReportData.ts` 从 `./buildLog` 导入 `unlocatedHeadline`，从协议导入 `ReportToolMessage`。沿用原始字符串和传统链接器续行。

```ts
export interface ReportToolMessage {
    severity: DiagnosticSeverity;
    message: string;
}
```

```ts
function reportToolMessage(message: string): ReportToolMessage {
    const first = message.trimStart().split(/\r?\n/, 1)[0];
    const headline = unlocatedHeadline(first) ?? first;
    const level = /\b(error|warning)\b/i.exec(headline)?.[1].toLowerCase();
    return { severity: level === 'warning' ? 'warning' : 'error', message };
}
```

在 `collectReportData` 返回对象的 `diagnostics` 旁写入 `toolMessages: (input.report?.messages ?? []).map(reportToolMessage)`。现有 `unlocatedHeadline` 也识别 `Build aborted.` 等终止消息，保留错误提示。`build.errors` 与 `build.warnings` 仍取原始汇总。

- [x] 将可展示的条目合并到协议中的纯函数。`diagnostics.ts` 的 `willUpdate`、数量、过滤和 `overview.ts` 的最近四条均从该函数取值。只在 `'file' in entry` 时生成源码跳转。无位置消息用 `white-space: pre-wrap` 展示，日志按钮复用 `report-tab` 事件。

```ts
export function reportEntries(data: ReportData): (ReportDiagnostic | ReportToolMessage)[] {
    return [...(data.toolMessages ?? []), ...data.diagnostics];
}
```

```ts
this.dispatchEvent(new CustomEvent('report-tab', {
    detail: 'log', bubbles: true, composed: true
}));
```

新增中英文文案“工具消息 / Tool message”“查看日志 / View log”。若汇总中存在未展示的错误或警告，显示“仅列出已解析的消息，请查看日志 / Only parsed messages are listed. Check the log.”。无日志时隐藏按钮。保留信息筛选及其重置规则。Markdown 诊断页从同一函数逐行导出，工具行的位置填 `Tool`，消息中的 `|` 转义，换行转换为 `<br>`。

- [x] 在 `test/ui/report-smoke.cjs` 的信息筛选用例后加入浏览器断言。`test/report-panel.test.cjs` 复用 `reportHarness()`，验证导出。

```js
const linker = 'demo.axf: Error: L6218E: Undefined symbol missing (referred from main.o).';
await page.evaluate(postReport, {
    ...fixture, revision: 12, diagnostics: [],
    build: { ...fixture.build, result: 'failed', errors: 1, warnings: 0 },
    toolMessages: [{ severity: 'error', message: linker }],
    log: { text: linker, truncated: false }
});
await page.locator('.ku-diagnostics-body').getByText(linker, { exact: true }).waitFor();
await page.getByRole('button', { name: '查看日志' }).click();
await page.locator('.ku-log-pre').filter({ hasText: linker }).waitFor();
```

```js
test('exports unlocated tool messages with continuation lines', async () => {
    const h = reportHarness();
    const snapshot = h.snapshot('A');
    snapshot.data.toolMessages = [{ severity: 'error', message: 'L107: OVERFLOW\nSPACE: DATA' }];
    h.next = async () => snapshot;
    await h.panel.show('diagnostics');
    const [editor] = h.panels;
    editor.receive({ type: 'ready' });
    await turn();
    editor.receive({ type: 'export', reportId: delivered(editor).reportId, tab: 'diagnostics' });
    await turn();
    assert.match(h.saved[0][1], /L107: OVERFLOW<br>SPACE: DATA/);
});
```

- [x] 运行 `npm run compile`、`node --test test/report-capacity.test.cjs test/report-panel.test.cjs` 和 `node test/ui/report-smoke.cjs`。验证 A1 表中三行及混合警告、截断日志。独立提交建议为 `fix(report): show unlocated build messages and retain log context`。

### Task 2 · 区分本次快照、增量复用与磁盘记录

**输入与输出** 沿用 `ReportInput` 和 `CapturedReportMemory`。为后者增加 `readonly reused?: boolean`。在 `ReportData` 增加 `memorySource?: 'captured' | 'reused' | 'disk' | 'log' | 'unavailable'`。`memorySource` 表示界面主要数值的依据。

- [x] 在 `test/report-capacity.test.cjs` 加入以下回归。运行 `node --test test/report-capacity.test.cjs`，旧实现会取到 100 B。

```js
test('an attempt never borrows a previous unverified listing', async t => {
    const { root, input, storage } = await reportFixture(t);
    await fs.writeFile(path.join(root, 'demo.map'), armRows(100));
    for (const status of ['failed', 'cancelled', 'running', 'success']) {
        const build = { status, started: 1797120000000 };
        const data = await collectReportData({ ...input, build }, storage);
        assert.equal(data.memory, undefined);
        assert.equal(data.size, undefined);
        assert.equal(data.memorySource, 'unavailable');
        assert.equal(data.build.at, build.started);
    }
    const disk = await collectReportData(input, storage);
    assert.equal(disk.memorySource, 'disk');
    assert.equal(disk.memory.regions[0].used, 100);
    await assert.rejects(fs.stat(storage.fsPath), { code: 'ENOENT' });
});
```

- [x] 将 `src/app/extensionHost.ts:2219` 处的 `captureBuildMemory` 改为 `async`，将已有判定传给报告。单工程和工作区构建已共用此入口。保持 `unchanged` 时不传 `storage` 的规则。

```ts
const capture = await captureReportMemory(project, target, unchanged ? undefined : storage,
    published.paths, published.existingListings);
return unchanged ? { ...capture, reused: true } : capture;
```

- [x] 在 `src/buildReportData.ts:60` 保留原 `owner` 比较。用下面的读取分支替换原有 `Promise.all`，避免显式空快照或目标不匹配时读到其他目标的文件。将 `memorySource` 放入返回对象。用 `at: input.build?.at ?? input.build?.started` 替换 `build` 中仅检查 `at` 的表达式。

```ts
const diskOnly = !input.build && !input.report && !input.log && !input.capturedMemory;
const [artifacts, memory, capacity] = await Promise.all([
    readArtifacts(project, target, output, storage?.fsPath),
    capture ? structuredClone(capture.map) : diskOnly ? readMemory(project, target) : undefined,
    readCapacity(project, target, input.projectBytes)
]);
const memorySource: ReportData['memorySource'] = memory?.regions.length
    ? (capture ? (capture.reused ? 'reused' : 'captured') : 'disk')
    : input.report?.size ? 'log' : 'unavailable';
```

保留 `applySnapshot` 和 `buildSize`。若只有链接上限，仍从 `Program Size` 读取用量。无快照且无本次大小时，说明“本次操作没有可核验的内存数据”，避免建议用户开启已经启用的 Map 输出。`diskOnly` 分支沿用原有缺失、无法解析提示。

- [x] `keilUtility.mapSymbols` 取同一份报告的 `memory`，移除 `artifacts.find` 和该模块不再使用的 `readMapReport` 导入。打开选择列表之前校验 `revision` 和 `buildAttempt`，以免切换目标后显示上一份内容。

```ts
const seen = revision;
const attempt = buildAttempt;
const binding = await collectReportBinding();
if (seen !== revision || attempt !== buildAttempt || disposed) return;
const map = binding?.data.memory;
```

在 `src/webviewText.ts` 为 `memorySource` 五个值配中英文文案。概览和内存页共用 `panelText`，Markdown 概览及内存导出附 `Memory source`，Map 列表标题复用 `src/strings.ts` 中的来源提示。产物页显示“当前磁盘文件 / Files on disk”，文件时间仍取 `artifact.modified`。`built` 文案改为“开始时间 / Started”。

- [x] 在 `test/report-capacity.test.cjs` 增加复用和日志回退检查。`test/host-incremental-build-regression.cjs:239` 已覆盖新宿主中的无变更增量，紧随 `previousLink.memory?.source` 断言加上 `assert.equal(previousLink.memorySource, 'reused')`。保留原有断言，验证共享输出目录不会误用 Map，旧 ELF 不会被重写或误判为新产物。

```js
test('verified reuse and log-only results stay distinct', async t => {
    const { root, input } = await reportFixture(t);
    await fs.writeFile(path.join(root, 'demo.map'), armRows(100));
    const build = { status: 'success', started: 1797120000000 };
    const snapshot = await captureReportMemory(input.project, input.target, undefined);
    const reuse = await collectReportData({ ...input, build,
        capturedMemory: { ...snapshot, reused: true } }, undefined);
    assert.equal(reuse.memorySource, 'reused');
    assert.equal(reuse.memory.regions[0].delta, undefined);
    const log = 'Program Size: Code=240 RO-data=16 RW-data=0 ZI-data=32';
    const data = await collectReportData({ ...input, build, log,
        report: parseBuildLog(root, log) }, undefined);
    assert.equal(data.memorySource, 'log');
    assert.equal(data.size.flash, 256);
    assert.equal(data.memory, undefined);
});
```

- [x] 运行 `npm run compile`、`node --test test/report-capacity.test.cjs test/report-panel.test.cjs`、`node test/ui/report-smoke.cjs` 和 `npm run test:host:incremental`。对照 A2 表走查四种来源，包含不同 Target 共用输出目录。独立提交建议为 `fix(report): separate captured memory from disk listings`。

### Task 3 · 将五组界面检查接入 Windows CI

**输入与输出** `npm test` 已生成 `out/`。`test:ui` 继续支持独立运行，CI 使用新增 `test:ui:compiled`，不重复编译。

- [x] 在 `package.json` 中为当前 UI 命令拆出已编译入口，保持现有顺序。

```json
{
  "test:ui": "npm run compile && npm run test:ui:compiled",
  "test:ui:compiled": "node test/target-settings-smoke.cjs && node test/ui/report-smoke.cjs && node test/ui/flash-smoke.cjs && node test/ui/environment-smoke.cjs && node test/ui/frontend-edge-cases.cjs"
}
```

- [x] `.github/workflows/ci.yml` 同一 Windows 作业中紧接 `npm test` 加入以下步骤。

```yaml
      - name: Run Webview smoke tests with Edge
        run: npm run test:ui:compiled
```

- [x] 本地依次运行 `npm run lint`、`npm test`、`npm run test:ui:compiled`。确认五组脚本都执行，任一返回非零时步骤失败。远程结果以 PR 的 Windows 作业为准。独立提交建议为 `ci: run webview smoke tests on Windows`。

## 交付边界

合入前记录每项测试环境、结果和未覆盖范围。A1 独立回退只影响工具消息展示，A2 独立回退影响来源标记及读取策略，A3 独立回退恢复原有脚本和 CI。三项均不迁移历史文件。后续 B、C、D 的取舍与验证场景见路线图。
