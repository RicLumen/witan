import { createRequire } from 'node:module';

// The same relative path works from both src/ and the tracked dist/ directory.
export const version: string = createRequire(import.meta.url)('../package.json').version;
