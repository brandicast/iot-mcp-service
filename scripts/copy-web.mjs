import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const rootDir = resolve(__dirname, '..');
const srcWeb = resolve(rootDir, 'web');
const destPublic = resolve(rootDir, 'dist', 'public');

if (!existsSync(srcWeb)) {
  console.error(`[copy-web] Source directory does not exist: ${srcWeb}`);
  process.exit(1);
}

rmSync(destPublic, { recursive: true, force: true });
mkdirSync(destPublic, { recursive: true });
cpSync(srcWeb, destPublic, { recursive: true });
console.log(`[copy-web] Copied static assets to ${destPublic}`);

function readJsonSafe(filePath) {
  try {
    if (!existsSync(filePath)) return null;
    return JSON.parse(readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function getBuildDateYmd(timeZone) {
  try {
    const formatted = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit'
    }).format(new Date());
    const compact = formatted.replace(/-/g, '');
    if (/^\d{8}$/.test(compact)) return compact;
  } catch {
    // Fallback to UTC date if TZ is invalid
  }
  return new Date().toISOString().slice(0, 10).replace(/-/g, '');
}

const pkg = readJsonSafe(resolve(rootDir, 'package.json'));
const semver =
  pkg && typeof pkg.version === 'string' && pkg.version.trim() !== ''
    ? pkg.version.trim()
    : '1.0.0';

const buildVersionPath = resolve(rootDir, 'build-version.json');
const existing = readJsonSafe(buildVersionPath);
const existingDate =
  existing && typeof existing.date === 'string' && /^\d{8}$/.test(existing.date)
    ? existing.date
    : null;
const existingSeq =
  existing && typeof existing.seq === 'number' && Number.isInteger(existing.seq) && existing.seq > 0
    ? existing.seq
    : 0;

const today = getBuildDateYmd(process.env.TIMEZONE || 'Asia/Taipei');
const builtAt = new Date().toISOString();

let date = today;
let seq = 1;
let version = '';

const envBuildVersion = (process.env.BUILD_VERSION || '').trim();
const envBuildSeqRaw = (process.env.BUILD_SEQ || '').trim();
const envBuildSeq = /^\d+$/.test(envBuildSeqRaw) ? Number(envBuildSeqRaw) : 0;
const freeze = process.env.BUILD_FREEZE === '1';

if (envBuildVersion !== '') {
  version = envBuildVersion;
  if (existingDate) date = existingDate;
  if (existingSeq > 0) seq = existingSeq;
} else if (envBuildSeq > 0) {
  date = today;
  seq = envBuildSeq;
  version = `v${semver}+${date}.${String(seq).padStart(2, '0')}`;
} else if (freeze && existingDate && existingSeq > 0) {
  date = existingDate;
  seq = existingSeq;
  version = `v${semver}+${date}.${String(seq).padStart(2, '0')}`;
} else {
  if (existingDate === today) {
    seq = existingSeq + 1;
  } else {
    date = today;
    seq = 1;
  }
  version = `v${semver}+${date}.${String(seq).padStart(2, '0')}`;
  writeFileSync(
    buildVersionPath,
    `${JSON.stringify({ date, seq, version, builtAt }, null, 2)}\n`,
    'utf8'
  );
}

const buildInfo = {
  version,
  semver,
  buildDate: date,
  buildSeq: seq,
  builtAt
};

mkdirSync(resolve(rootDir, 'dist'), { recursive: true });
writeFileSync(
  resolve(rootDir, 'dist', 'build-info.json'),
  `${JSON.stringify(buildInfo, null, 2)}\n`,
  'utf8'
);
console.log(`[copy-web] Build version: ${version}`);
