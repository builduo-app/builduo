import eslint from '@eslint/js'
import tseslint from 'typescript-eslint'
import globals from 'globals'

export default tseslint.config(
  eslint.configs.recommended,
  ...tseslint.configs.recommended,
  {
    languageOptions: {
      globals: {
        ...globals.worker,
      },
      // No type-aware rules are enabled, so no projectService: with it, every file outside
      // tsconfig's `include` (the config files, scripts/) fails to parse and run_check fails
    },
  },
  {
    rules: {
      '@typescript-eslint/no-unused-vars': ['warn', {
        argsIgnorePattern: '^_',
        varsIgnorePattern: '^_',
      }],
      '@typescript-eslint/no-explicit-any': 'warn',
      '@typescript-eslint/consistent-type-imports': 'warn',
    },
  },
  {
    ignores: [
      'node_modules/',
      '.wrangler/',
      'drizzle/',
      'build/',
      'dist/',
      'worker-configuration.d.ts',
    ],
  },
)
