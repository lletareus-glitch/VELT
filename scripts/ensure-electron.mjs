import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const require = createRequire(path.join(rootDir, 'package.json'));

function getPlatformExe() {
  if (process.platform === 'win32') return 'electron.exe';
  if (process.platform === 'darwin') return 'Electron.app/Contents/MacOS/Electron';
  return 'electron';
}

export async function ensureElectronBinary() {
  const electronDir = path.join(rootDir, 'node_modules', 'electron');
  const distDir = path.join(electronDir, 'dist');
  const exeRel = getPlatformExe();
  const exePath = path.join(distDir, exeRel);
  const pathTxt = path.join(electronDir, 'path.txt');

  if (fs.existsSync(exePath) && fs.existsSync(pathTxt)) {
    return exePath;
  }

  console.log('[VELT Setup] Downloading & extracting Electron runtime...');
  const pkg = JSON.parse(fs.readFileSync(path.join(electronDir, 'package.json'), 'utf-8'));
  const { downloadArtifact } = require('@electron/get');
  const zipPath = await downloadArtifact({
    version: pkg.version,
    artifactName: 'electron',
    platform: process.platform,
    arch: process.arch,
  });

  fs.mkdirSync(distDir, { recursive: true });
  if (process.platform === 'win32') {
    execFileSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-Command',
        `Expand-Archive -Path '${zipPath.replace(/'/g, "''")}' -DestinationPath '${distDir.replace(/'/g, "''")}' -Force`,
      ],
      { stdio: 'inherit' }
    );
  } else {
    execFileSync('unzip', ['-oq', zipPath, '-d', distDir], { stdio: 'inherit' });
  }

  fs.writeFileSync(pathTxt, exeRel, 'utf-8');
  console.log('[VELT Setup] Electron runtime ready:', exePath);
  return exePath;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  ensureElectronBinary().catch((err) => {
    console.error('[VELT Setup] Failed:', err);
    process.exit(1);
  });
}
