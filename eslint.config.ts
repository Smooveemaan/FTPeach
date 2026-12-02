import js from '@eslint/js';
import eslintReact from '@eslint-react/eslint-plugin';
import reactHooks from 'eslint-plugin-react-hooks';
import prettier from 'eslint-config-prettier';
import globals from 'globals';
import tseslint from 'typescript-eslint';

/**
 * A preset ESLint no longer ships would otherwise drop its whole rule set
 * silently, leaving a green lint that checks less than it did.
 */
function presetRules(name: string, preset: { rules?: unknown } | undefined) {
  if (!preset?.rules)
    throw new Error(`ESLint preset "${name}" is missing; check the plugin version.`);
  return preset.rules as Record<string, unknown>;
}

export default [
  {
    ignores: [
      '.tools/**',
      '.tmp/**',
      '.local/**',
      'dist/**',
      'release/**',
      'node_modules/**',
      'vendor/**',
      'src-tauri/target/**',
      'coverage/**',
      'private/**',
    ],
  },

  // Renderer (src/**) — ESM, browser globals, JSX/React.
  {
    files: ['src/**/*.{ts,tsx}'],
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'module',
      globals: globals.browser,
      parser: tseslint.parser,
      parserOptions: {
        ecmaFeatures: { jsx: true },
        // Type-aware linting. Without it the rules that need type information
        // (no-floating-promises, no-misused-promises, …) silently never run —
        // and in an app whose entire job is async I/O, those are the rules
        // that matter most.
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    plugins: {
      '@eslint-react': eslintReact,
      'react-hooks': reactHooks,
      '@typescript-eslint': tseslint.plugin,
    },
    rules: {
      ...js.configs.recommended.rules,
      ...presetRules(
        '@eslint-react/recommended-typescript',
        eslintReact.configs['recommended-typescript'],
      ),
      ...presetRules(
        '@eslint-react/disable-naming-convention',
        eslintReact.configs['disable-naming-convention'],
      ),
      ...presetRules('@eslint-react/disable-web-api', eslintReact.configs['disable-web-api']),
      ...presetRules('react-hooks/recommended', reactHooks.configs.recommended),
      ...presetRules(
        'typescript-eslint/recommended-type-checked',
        tseslint.configs.recommendedTypeChecked[2],
      ),
      // Public hooks must declare their contract; applying the broad boundary
      // rule would also require unrelated component and utility annotations.
      'no-restricted-syntax': [
        'error',
        {
          selector:
            ':matches(ExportNamedDeclaration, ExportDefaultDeclaration) > FunctionDeclaration[id.name=/^use[A-Z]/]:not([returnType])',
          message: 'Exported hooks must declare an explicit return type.',
        },
        {
          selector:
            'ExportNamedDeclaration > VariableDeclaration > VariableDeclarator[id.name=/^use[A-Z]/]:not([id.typeAnnotation]) > :matches(ArrowFunctionExpression, FunctionExpression):not([returnType])',
          message: 'Exported hooks must declare an explicit return type.',
        },
      ],
      // `eslint-plugin-react-hooks` remains the single source of truth for
      // hooks and React Compiler rules; disable the overlapping `@eslint-react`
      // mirrors so suppressions and compiler policy stay in one place.
      '@eslint-react/error-boundaries': 'off',
      '@eslint-react/exhaustive-deps': 'off',
      '@eslint-react/purity': 'off',
      '@eslint-react/rules-of-hooks': 'off',
      '@eslint-react/set-state-in-effect': 'off',
      '@eslint-react/set-state-in-render': 'off',
      '@eslint-react/static-components': 'off',
      '@eslint-react/unsupported-syntax': 'off',
      '@eslint-react/use-memo': 'off',
      // Deliberate idioms not flagged by `eslint-plugin-react`: synchronous
      // layout/focus `flushSync`, static index keys, `cloneElement` in
      // PaneTitleBar, `forwardRef` wrappers, and non-hook `use*` API methods.
      '@eslint-react/dom-no-flush-sync': 'off',
      '@eslint-react/no-array-index-key': 'off',
      '@eslint-react/no-clone-element': 'off',
      '@eslint-react/no-forward-ref': 'off',
      '@eslint-react/no-unnecessary-use-prefix': 'off',
      '@eslint-react/use-state': 'off',
      // Every remaining suppression of this rule carries a written reason for
      // why including the dependency would produce wrong behaviour. `error`
      // rather than the preset's `warn` so that stays a deliberate act.
      'react-hooks/exhaustive-deps': 'error',
      // The three React Compiler rules below are off; the other 13 in the
      // preset are on. Each of these three reads a deliberate idiom in this
      // codebase as a defect, and satisfying them would mean restructuring
      // working code rather than fixing anything.
      //
      // `refs` infers at the level of a hook's whole return value: because
      // useDragMove returns a ref alongside `dragInfo` from useState, every
      // read of `dragMove.dragInfo` in Workspace is reported as a render-phase
      // ref access, as is passing `ghostRef` to a `ref` prop, which never
      // touches `.current` at all.
      //
      // `immutability` and `set-state-in-effect` both land on the latest-value
      // ref pattern (`onDropRef.current = onDrop`), which keeps a stable
      // callback identity without re-subscribing native listeners on every
      // render, and on resetting a field when its subject changes
      // (`useEffect(() => setText(''), [currentPath])`).
      //
      // Revisit these when the rules can distinguish a ref from its
      // neighbours in the same object.
      'react-hooks/refs': 'off',
      'react-hooks/immutability': 'off',
      'react-hooks/set-state-in-effect': 'off',
      '@typescript-eslint/no-floating-promises': 'error',
      '@typescript-eslint/no-misused-promises': 'error',
      '@typescript-eslint/require-await': 'error',
      '@typescript-eslint/no-unnecessary-condition': 'error',
      // ignoreRestSiblings: this codebase's destructure-to-omit-secrets idiom
      // (`const { password, ...rest } = site`) deliberately leaves `password`
      // unused — it exists only to keep it out of `rest`.
      'no-unused-vars': 'off',
      'no-undef': 'off',
      '@typescript-eslint/no-unused-vars': [
        'warn',
        { argsIgnorePattern: '^_', ignoreRestSiblings: true },
      ],
      '@typescript-eslint/no-unused-expressions': 'off',
    },
  },

  // Tests — Node + node:test globals, either module system depending on extension.
  {
    files: ['test/**/*.cjs'],
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'commonjs',
      globals: { ...globals.node, ...globals.browser },
    },
    rules: {
      ...js.configs.recommended.rules,
      'no-unused-vars': 'off',
    },
  },
  {
    files: ['test/**/*.{ts,tsx}'],
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'module',
      globals: { ...globals.node, ...globals.browser },
      parser: tseslint.parser,
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    plugins: {
      '@typescript-eslint': tseslint.plugin,
    },
    rules: {
      ...js.configs.recommended.rules,
      'no-empty': 'off',
      'no-unused-vars': ['warn', { argsIgnorePattern: '^_' }],
      'no-redeclare': 'off',
      '@typescript-eslint/no-floating-promises': [
        'error',
        {
          allowForKnownSafeCalls: [
            { from: 'package', name: ['describe', 'it', 'suite', 'test'], package: 'node:test' },
          ],
        },
      ],
    },
  },

  // Root TypeScript configs and scripts — Node, ESM.
  {
    files: ['*.ts', 'scripts/**/*.ts'],
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'module',
      globals: globals.node,
      parser: tseslint.parser,
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    plugins: {
      '@typescript-eslint': tseslint.plugin,
    },
    rules: {
      ...js.configs.recommended.rules,
      'no-empty': 'off',
      'no-unused-vars': ['warn', { argsIgnorePattern: '^_' }],
      '@typescript-eslint/no-floating-promises': 'error',
    },
  },

  // Plain ESM scripts (if any) — Node, without TypeScript project service.
  {
    files: ['scripts/**/*.mjs'],
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'module',
      globals: globals.node,
    },
    rules: {
      ...js.configs.recommended.rules,
      'no-empty': 'off',
      'no-unused-vars': ['warn', { argsIgnorePattern: '^_' }],
    },
  },

  // Prettier last — turns off any ESLint formatting rules that would
  // conflict with it; all formatting is Prettier's job, not ESLint's.
  prettier,
];
