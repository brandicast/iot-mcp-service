import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export interface BuildInfo {
  version: string;
  semver: string;
  buildDate: string;
  buildSeq: number;
  builtAt: string | null;
}

interface BuildVersionJson {
  date?: unknown;
  seq?: unknown;
  version?: unknown;
  builtAt?: unknown;
}

export function formatBuildVersion(semver: string, buildDate: string, buildSeq: number): string {
  const cleanSemver = semver.trim() || '1.0.0';
  const paddedSeq = String(Math.max(0, Math.floor(buildSeq))).padStart(2, '0');
  return `v${cleanSemver}+${buildDate}.${paddedSeq}`;
}

function readJsonFile<T>(filePath: string): T | null {
  try {
    if (!existsSync(filePath)) return null;
    const raw = readFileSync(filePath, 'utf8');
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

function getDefaultRootDir(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  return resolve(here, '..', '..');
}

/**
 * Loads build version metadata without import-time side effects.
 * Prefers `dist/build-info.json`, then falls back to `package.json` + `build-version.json`.
 */
export function loadBuildInfo(rootDir = getDefaultRootDir()): BuildInfo {
  const distInfoPath = resolve(rootDir, 'dist', 'build-info.json');
  const distInfo = readJsonFile<Partial<BuildInfo>>(distInfoPath);
  if (
    distInfo &&
    typeof distInfo.version === 'string' &&
    distInfo.version.trim() !== '' &&
    typeof distInfo.semver === 'string' &&
    typeof distInfo.buildDate === 'string' &&
    typeof distInfo.buildSeq === 'number'
  ) {
    return {
      version: distInfo.version,
      semver: distInfo.semver,
      buildDate: distInfo.buildDate,
      buildSeq: distInfo.buildSeq,
      builtAt: typeof distInfo.builtAt === 'string' ? distInfo.builtAt : null
    };
  }

  const pkg = readJsonFile<{ version?: unknown }>(resolve(rootDir, 'package.json'));
  const semver =
    pkg && typeof pkg.version === 'string' && pkg.version.trim() !== ''
      ? pkg.version.trim()
      : '1.0.0';

  const bv = readJsonFile<BuildVersionJson>(resolve(rootDir, 'build-version.json'));
  if (
    bv &&
    typeof bv.date === 'string' &&
    /^\d{8}$/.test(bv.date) &&
    typeof bv.seq === 'number' &&
    Number.isInteger(bv.seq) &&
    bv.seq > 0
  ) {
    const version =
      typeof bv.version === 'string' && bv.version.trim() !== ''
        ? bv.version.trim()
        : formatBuildVersion(semver, bv.date, bv.seq);
    return {
      version,
      semver,
      buildDate: bv.date,
      buildSeq: bv.seq,
      builtAt: typeof bv.builtAt === 'string' ? bv.builtAt : null
    };
  }

  return {
    version: `v${semver}+dev`,
    semver,
    buildDate: '00000000',
    buildSeq: 0,
    builtAt: null
  };
}
