import { configDefaults, defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // scratch/ holds untracked review transcripts and reviewer experiments;
    // never let a stray *.test.ts there break the suite. Spread the defaults
    // first: an explicit exclude replaces them wholesale. The vitest 4
    // defaults are only node_modules + .git, so dist is re-added explicitly.
    exclude: [...configDefaults.exclude, '**/dist/**', 'scratch/**'],
  },
});
