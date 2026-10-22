import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // scratch/ holds untracked review transcripts and reviewer experiments;
    // never let a stray *.test.ts there break the suite.
    exclude: ['**/node_modules/**', '**/dist/**', 'scratch/**'],
  },
});
