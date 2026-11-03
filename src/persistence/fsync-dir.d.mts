export function fsyncDir(
  dir: string,
  options?: {
    platform?: NodeJS.Platform;
    openSync?: (path: string, flags: string) => number;
    fsyncSync?: (fd: number) => void;
    closeSync?: (fd: number) => void;
  },
): void;
