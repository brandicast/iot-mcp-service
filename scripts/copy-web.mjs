import { cpSync, existsSync, mkdirSync, rmSync } from 'node:fs';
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
