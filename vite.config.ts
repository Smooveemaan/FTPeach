import { defineConfig } from 'vite';
import type { Plugin } from 'vite';
import react from '@vitejs/plugin-react';

const DEV_ERROR_ENDPOINT = '/__dev/error';
const MAX_DEV_ERROR_BODY_BYTES = 16 * 1024;
const REDUCED_MOTION_FEATURE = /\(\s*prefers-reduced-motion\s*:\s*reduce\s*\)/gi;

export function isForceMotionEnabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  const value = env.FTPEACH_FORCE_MOTION?.trim().toLowerCase();
  return value === '1' || value === 'true';
}

export function disableReducedMotionCss(code: string): string {
  return code.replace(REDUCED_MOTION_FEATURE, '(max-width: 0px) and (min-width: 1px)');
}

export function devForceMotionPlugin(enabled = isForceMotionEnabled()): Plugin {
  return {
    name: 'ftpeach-dev-force-motion',
    apply: 'serve',
    config() {
      return {
        define: {
          'import.meta.env.VITE_FTPEACH_FORCE_MOTION': JSON.stringify(enabled ? '1' : ''),
        },
      };
    },
    configureServer(server) {
      if (enabled) {
        server.config.logger.info(
          'FTPeach dev: ignoring prefers-reduced-motion (FTPEACH_FORCE_MOTION)',
        );
      }
    },
    transform(code, id) {
      if (!enabled) return null;
      const cleanId = id.split('?', 1)[0] ?? id;
      if (!cleanId.endsWith('.css')) return null;
      const transformed = disableReducedMotionCss(code);
      return transformed === code ? null : { code: transformed, map: null };
    },
  };
}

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
  plugins: [react(), devErrorPlugin(), devForceMotionPlugin()],
  base: './',
  optimizeDeps: {
    // Only scan the app entries; otherwise Vite crawls HTML under site/, dist-site/,
    // test/ and local ignored directories during dependency discovery.
    entries: ['index.html', 'confirmation.html'],
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    manifest: true,
    rollupOptions: {
      input: {
        main: 'index.html',
        confirmation: 'confirmation.html',
      },
    },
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
