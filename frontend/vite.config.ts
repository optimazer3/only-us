import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

const worker = new URL('./service-worker.js', import.meta.url);

const proxy = {
  '/api': { target: 'http://127.0.0.1:3000', ws: true },
  '/healthz': 'http://127.0.0.1:3000',
};

export default defineConfig({
  plugins: [react(), {
    name: 'only-us-service-worker',
    apply: 'build',
    generateBundle(_, bundle) {
      const source = readFileSync(worker, 'utf8');
      const assets = Object.keys(bundle).filter(name => /^assets\//.test(name)).map(name => '/' + name);
      const version = createHash('sha256').update(source).update(JSON.stringify(assets)).digest('hex').slice(0, 16);
      this.emitFile({
        type: 'asset', fileName: 'sw.js',
        source: source.replace('__ONLY_US_WORKER_VERSION__', version).replace('["__ONLY_US_ASSETS__"]', JSON.stringify(assets)),
      });
    },
  }],
  server: { host: 'localhost', port: 5173, strictPort: true, proxy },
  preview: { host: 'localhost', port: 5173, strictPort: true, proxy },
});
