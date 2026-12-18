import { spawn } from 'node:child_process';
import http from 'node:http';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildGuard } from './build-guard.mjs';
import { ensureElectronBinary } from './ensure-electron.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const require = createRequire(path.join(rootDir, 'package.json'));

const DEV_URL = 'http://localhost:5173';

function waitForServer(url, timeoutMs = 20000) {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const attempt = () => {
      const req = http.get(url, (res) => {
        res.resume();
        resolve();
      });
      req.on('error', () => {
        if (Date.now() - start > timeoutMs) {
          reject(new Error(`Timed out waiting for Vite dev server at ${url}`));
        } else {
          setTimeout(attempt, 250);
        }
      });
    };
    attempt();
  });
}

await ensureElectronBinary();
await buildGuard({ prod: false });

// Spawn Vite & Electron directly without `shell: true` so paths with spaces work
// and `.kill()` cleanly terminates the real child processes on Windows (no orphan `node.exe`).
const viteCli = path.join(rootDir, 'node_modules', 'vite', 'bin', 'vite.js');
const electronExe = require('electron');

const viteProc = spawn(process.execPath, [viteCli, '--port', '5173', '--strictPort'], {
  cwd: rootDir,
  stdio: 'inherit',
  shell: false,
});

let electronProc = null;
let exiting = false;

function shutdown(code = 0) {
  if (exiting) return;
  exiting = true;
  if (electronProc && !electronProc.killed) {
    electronProc.kill();
  }
  if (viteProc && !viteProc.killed) {
    viteProc.kill();
  }
  process.exit(code);
}

process.on('SIGINT', () => shutdown(0));
process.on('SIGTERM', () => shutdown(0));

viteProc.on('exit', (code) => {
  shutdown(code ?? 0);
});

try {
  await waitForServer(DEV_URL);
  console.log(`[VELT Dev] Vite ready at ${DEV_URL}. Launching Electron...`);

  electronProc = spawn(String(electronExe), ['.'], {
    cwd: rootDir,
    stdio: 'inherit',
    shell: false,
    env: {
      ...process.env,
      VITE_DEV_SERVER_URL: DEV_URL,
    },
  });

  electronProc.on('exit', (code) => {
    shutdown(code ?? 0);
  });
} catch (err) {
  console.error('[VELT Dev]', err.message);
  shutdown(1);
}
