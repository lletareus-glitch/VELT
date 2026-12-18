import { defineConfig } from 'vite';

export default defineConfig({
  // Relative asset paths so Electron can load dist/index.html completely offline via file://
  base: './',
  server: {
    port: 5173,
    strictPort: true,
    open: false,
  },
  build: {
    target: 'es2022',
    sourcemap: false,
    outDir: 'dist',
  },
});
