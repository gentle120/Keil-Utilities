import js from '@eslint/js';
import tseslint from 'typescript-eslint';
import globals from 'globals';

export default tseslint.config(
    {
        ignores: ['out/**', 'dist/**', 'media/**', 'res/**', 'node_modules/**', '.vscode-test/**']
    },
    js.configs.recommended,
    ...tseslint.configs.recommended,
    {
        // Extension host and shared modules: Node + the vscode API surface.
        files: ['src/**/*.ts'],
        ignores: ['src/webview/**/*.ts'],
        languageOptions: { globals: { ...globals.node } },
        rules: {
            'no-console': 'error',
            // Sanitizers against Keil-native XML/logs/ANSI must match control chars by design.
            'no-control-regex': 'off',
            '@typescript-eslint/no-explicit-any': 'error',
            '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_', ignoreRestSiblings: true }],
            '@typescript-eslint/no-non-null-assertion': 'off' // established style: ref!.group! after guards
        }
    },
    {
        // Webview bundle: DOM only. Must not reach Node or the vscode module.
        files: ['src/webview/**/*.ts'],
        languageOptions: { globals: { ...globals.browser } },
        rules: {
            'no-console': 'error'
        }
    },
    {
        files: ['test/**/*.cjs', 'scripts/**/*.cjs'],
        languageOptions: {
            sourceType: 'commonjs',
            // Smoke tests drive page.evaluate callbacks that reference browser globals.
            globals: { ...globals.node, ...globals.browser }
        },
        rules: {
            '@typescript-eslint/no-require-imports': 'off',
            'no-control-regex': 'off', // fixtures embed control chars on purpose
            '@typescript-eslint/no-control-regex': 'off',
            'no-this-alias': 'off', // const self = this inside evaluate callbacks
            '@typescript-eslint/no-this-alias': 'off',
            'no-regex-spaces': 'off', // literal Keil log spacing in fixtures
            '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_', ignoreRestSiblings: true }],
            'no-redeclare': ['error', { builtinGlobals: false }] // `let origin` in browser-eval helpers
        }
    }
);
