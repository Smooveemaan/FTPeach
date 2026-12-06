import { defineConfig } from 'vite';
import type { Plugin } from 'vite';
import react from '@vitejs/plugin-react';

const DEV_ERROR_ENDPOINT = '/__dev/error';
const MAX_DEV_ERROR_BODY_BYTES = 16 * 1024;

function devErrorPlugin(): Plugin {
  return {
    name: 'ftpeach-dev-error',
    apply: 'serve',
    configureServer(server) {
      server.middlewares.use(DEV_ERROR_ENDPOINT, (req, res, next) => {
        if (req.method !== 'POST') {
          next();
          return;
        }
        const chunks: Buffer[] = [];
        let totalBytes = 0;
        let tooLarge = false;
        req.on('data', (chunk: Buffer) => {
          totalBytes += chunk.length;
          if (totalBytes > MAX_DEV_ERROR_BODY_BYTES) {
            tooLarge = true;
            return;
          }
          chunks.push(chunk);
        });
        req.on('end', () => {
          res.setHeader('Content-Type', 'application/json');
          if (tooLarge) {
            res.statusCode = 413;
            res.end(JSON.stringify({ ok: false, error: 'Payload too large' }));
            return;
          }
          let parsed: unknown;
          try {
            parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          } catch {
            res.statusCode = 400;
            res.end(JSON.stringify({ ok: false, error: 'Invalid JSON body' }));
            return;
          }
          const body = parsed as { target?: unknown; message?: unknown } | null;
          if (
            !body ||
            typeof body !== 'object' ||
            typeof body.target !== 'string' ||
            typeof body.message !== 'string'
          ) {
            res.statusCode = 400;
            res.end(JSON.stringify({ ok: false, error: 'Expected string target and message' }));
            return;
          }
          server.ws.send('ftpeach:dev-error', {
            target: body.target,
            message: body.message,
          });
          res.statusCode = 200;
          res.end(JSON.stringify({ ok: true, clients: server.ws.clients.size }));
        });
      });
    },
  };
}

export default defineConfig({
  plugins: [react(), devErrorPlugin()],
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
