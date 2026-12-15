import tseslint from 'typescript-eslint';

export default tseslint.config(
  { ignores: ['dist/**', 'src/generated/**', 'node_modules/**', 'coverage/**'] },
  ...tseslint.configs.recommended,
  {
    rules: {
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_' }],
      '@typescript-eslint/consistent-type-imports': ['error', { fixStyle: 'inline-type-imports', disallowTypeAnnotations: false }],
    },
  },
  {
    // Nest resolves constructor parameters from emitted type metadata, so injected
    // classes must be value imports, not `import type`.
    files: ['src/**/*.service.ts', 'src/**/*.controller.ts', 'src/**/*.api.ts', 'src/**/*.client.ts', 'src/**/mock-provider.ts', 'src/**/notifier.ts', 'src/common/http.ts', 'src/app.module.ts', 'src/**/*.adapter.ts', 'src/safeguards/ops-alerts.ts'],
    rules: { '@typescript-eslint/consistent-type-imports': 'off' },
  },
);
