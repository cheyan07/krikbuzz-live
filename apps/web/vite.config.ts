import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { defineConfig } from 'vite';
import tailwind from '@tailwindcss/vite';
export default defineConfig({
  plugins: [
    tailwind(),
    {
      name: 'offline-shell',
      apply: 'build',
      writeBundle(options, bundle) {
        const root = options.dir!;
        const assets = Object.keys(bundle)
          .filter((k) => k.startsWith('assets/'))
          .sort()
          .map((k) => '/' + k);
        const sw = join(root, 'sw.js');
        const template = readFileSync(sw, 'utf8');
        const hash = createHash('sha256').update(template).update(JSON.stringify(assets));
        for (const file of ['index.html', 'app.webmanifest', 'icon.svg'])
          hash.update(readFileSync(join(root, file)));
        writeFileSync(
          sw,
          template
            .replace('krik-shell-dev', 'krik-shell-' + hash.digest('hex').slice(0, 20))
            .replace('/* precache */', JSON.stringify(assets).slice(1, -1)),
        );
      },
    },
  ],
  server: {
    host: 'localhost',
    port: 5173,
    strictPort: true,
    fs: { allow: ['../..'] },
    proxy: { '/api': 'http://127.0.0.1:4100', '/ws': { target: 'ws://127.0.0.1:4100', ws: true } },
  },
  build: { outDir: '../../dist/web', emptyOutDir: true },
});
