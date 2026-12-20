import js from '@eslint/js';
import tseslint from 'typescript-eslint';
import prettier from 'eslint-config-prettier';

export default tseslint.config(
  { ignores: ['node_modules', 'dist', 'coverage'] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  prettier,
  // `any` needs an explanation (CLAUDE.md): allow it only via an explicit eslint-disable comment.
  { rules: { '@typescript-eslint/no-explicit-any': 'error' } },
);
