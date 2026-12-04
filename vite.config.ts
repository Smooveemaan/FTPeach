import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  base: './',
  optimizeDeps: {
    // Only scan the app entry; otherwise Vite crawls HTML under site/, dist-site/,
    // test/ and local ignored directories during dependency discovery.
    entries: ['index.html'],
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    manifest: true,
  },
  server: {
    host: '127.0.0.1',
    port: 5173,
    strictPort: true,
    // Transform the startup graph while Cargo prepares the native process.
    warmup: {
      clientFiles: [
        './src/main.tsx',
        './src/App.tsx',
        './src/platform/tauriApi.ts',
        './src/features/settings/ui.ts',
      ],
    },
    watch: {
      ignored: [
        '**/.vs/**',
        '**/.git/**',
        '**/node_modules/**',
        '**/release/**',
        '**/dist/**',
        '**/dist-site/**',
        '**/coverage/**',
        '**/test-results/**',
        // Non-renderer trees and local build caches can hold tens of thousands of
        // files; crawling them on startup blocks Vite's first responses for seconds.
        '**/.tools/**',
        '**/.local/**',
        '**/.agents/**',
        '**/private/**',
        '**/docs/**',
        '**/site/**',
        '**/assets/**',
        // Rust sources and build output under src-tauri/ are watched by Cargo, not
        // Vite; watching target/ also races cargo writes (EBUSY on Windows).
        '**/src-tauri/**',
      ],
    },
  },
});
