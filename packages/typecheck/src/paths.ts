import { normalize, resolve, sep } from 'node:path';

/** TypeScript uses normalized forward-slash paths at its host boundary. */
export const compilerPath = (file: string): string => normalize(file).split(sep).join('/');

/**
 * The same key for every spelling of a path Bun may report or take: relative to the working
 * directory, either slash, any drive-letter case on Windows. Bun is given forward slashes.
 */
export const pathKey = (path: string): string => {
  const canonical = compilerPath(resolve(path));
  return process.platform === 'win32' ? canonical.toLowerCase() : canonical;
};
