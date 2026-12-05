import tseslint from 'typescript-eslint'

export default [
  {
    ignores: [
      'dist/**',
      'web/dist/**',
      'web/test-results/**',
      'playwright-report/**',
      'node_modules/**',
      'orca-plugin/src/**'
    ]
  },
  ...tseslint.configs.recommended,
  {
    files: ['**/*.ts', '**/*.tsx'],
    languageOptions: {
      parserOptions: {
        ecmaFeatures: { jsx: true }
      }
    },
    rules: {
      '@typescript-eslint/no-explicit-any': 'off',
      '@typescript-eslint/no-unused-vars': [
        'warn',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrorsIgnorePattern: '^_' }
      ],
      '@typescript-eslint/no-empty-object-type': 'off',
      'no-console': 'off'
    }
  },
  {
    files: ['**/*.mjs', '**/*.js'],
    rules: {
      'no-undef': 'off',
      'no-unused-vars': ['warn', { argsIgnorePattern: '^_' }]
    }
  }
]
