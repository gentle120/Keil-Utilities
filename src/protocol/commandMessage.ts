// Typed contract for every message that reaches receive() — from the webview
// views, the command palette (via commandRegistry), and task execution.
// The action universe is frozen by test/action-inventory.test.cjs; this union
// must stay in sync with it (the inventory test checks both directions).

export const commandMessageActions = [
    'addFiles', 'addFolder', 'addGroup', 'attach', 'build', 'buildAndProgram', 'buildFlash',
    'checkEnvironment', 'clean', 'compileFile', 'configureAttach', 'configureFlash',
    'configureInstallation', 'configureLaunch', 'copyArtifactPath', 'createFile', 'createFolder',
    'createTarget', 'debug', 'debugQuick', 'debuggerDetails', 'debuggerSettings', 'deleteFile',
    'deleteFolder', 'deleteSelection', 'deleteTarget', 'detectAnyChip', 'detectChip',
    'detectInstallation', 'discover', 'editSourceOptions', 'excludeSource', 'exitProject',
    'exportAttach', 'exportCompilationDatabase', 'exportLaunch', 'flash', 'flashToolSettings',
    'import', 'includePaths', 'includeSource', 'inspectSourceOptions', 'installFlashTool',
    'language', 'memorySettings', 'moveFile', 'open', 'openArtifact', 'openKeil',
    'openOutputFolder', 'openProject', 'output', 'problems', 'project',
    'pythonSettings', 'rebuild', 'recoverAttach', 'recoverLaunch', 'refresh', 'refreshArtifacts',
    'refreshOutput', 'removeFile', 'removeGroup', 'renameFile', 'renameFolder', 'renameGroup',
    'renameSelection', 'restoreProject', 'revealArtifact', 'revealProjectFolder', 'revealSource',
    'scanProbes', 'selectCompiler', 'selectFlashBackend', 'selectFlashProbe', 'setFlashBackend',
    'setFlashChip', 'setFlashProbe', 'settings', 'setupCpp', 'stop', 'target', 'targetPaths',
    'targetSettings', 'useProject', 'workspaceBuild', 'workspaceRebuild',
] as const;

export type CommandAction = (typeof commandMessageActions)[number];

const commandActionSet: ReadonlySet<string> = new Set<string>(commandMessageActions);

// A command envelope as posted by webview panels/views. Panels that speak a
// richer protocol (report, flash, target settings) wrap their own messages
// first, so only these common fields cross into receive().
export interface CommandMessage {
    action: CommandAction;
    value?: unknown;
    revision?: number;
    directory?: string;
    sourceContext?: string;
}

const isRecord = (message: unknown): message is Record<string, unknown> =>
    typeof message === 'object' && message !== null && !Array.isArray(message);

// Guards unknown webview input; command palette and task paths supply literal
// actions and are covered by the inventory test instead.
export function isCommandMessage(message: unknown): message is CommandMessage {
    if (!isRecord(message)) return false;
    const kind = message.action;
    return typeof kind === 'string' && commandActionSet.has(kind);
}

// Normalises any inbound envelope into CommandMessage or rejects it before
// dispatch. Non-command action strings (panel-internal protocols) never
// reach receive(), so returning undefined matches the old silent guard.
export function asCommandMessage(input: unknown): CommandMessage | undefined {
    if (!isRecord(input)) return undefined;
    const kind = input.action;
    if (typeof kind !== 'string' || !commandActionSet.has(kind)) return undefined;
    const { value, revision, directory, sourceContext } = input;
    return {
        action: kind as CommandAction, value,
        revision: typeof revision === 'number' ? revision : undefined,
        directory: typeof directory === 'string' ? directory : undefined,
        sourceContext: typeof sourceContext === 'string' ? sourceContext : undefined,
    };
}
