import { garminProxy } from '@mi-scale/garmin/vite';
import basicSsl from '@vitejs/plugin-basic-ssl';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { defineConfig, type Plugin } from 'vite';

const root = import.meta.dirname;

/**
 * Emits `sw.js` from `src/sw.js` with the list of files to precache (every bundle output plus `public/`) and a
 * version derived from their contents, so any change (even to an unhashed file) replaces the old cache. The service worker is production-only.
 */
function serviceWorker(): Plugin {
  return {
    name: 'pwa-service-worker',
    apply: 'build',
    enforce: 'post', // run after Vite emits index.html, so it is part of the bundle (and the hash)
    generateBundle(_, bundle) {
      const publicDir = join(root, 'public');
      const walk = (dir: string): string[] =>
        readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
          e.isDirectory() ? walk(join(dir, e.name)) : [relative(publicDir, join(dir, e.name)).split(sep).join('/')],
        );
      const bundled = Object.keys(bundle).filter((f) => !f.endsWith('.map'));
      const copied = walk(publicDir).filter((f) => !f.endsWith('.map'));
      const files = ['./', ...[...bundled, ...copied].map((f) => `./${f}`)];
      // Hash contents, not just names: unhashed files (index.html, manifest, icons) can change without a rename.
      const hash = createHash('sha256');
      for (const out of Object.values(bundle)) {
        if (out.fileName.endsWith('.map')) continue;
        hash.update(out.fileName).update('\0').update(out.type === 'chunk' ? out.code : out.source).update('\0');
      }
      for (const f of copied) hash.update(f).update('\0').update(readFileSync(join(publicDir, f))).update('\0');
      const version = hash.digest('hex').slice(0, 12);
      const source = readFileSync(join(root, 'src/sw.js'), 'utf8')
        .replace('self.__PRECACHE__', JSON.stringify(files))
        .replace('self.__VERSION__', JSON.stringify(version));
      this.emitFile({ type: 'asset', fileName: 'sw.js', source });
    },
  };
}

// `pnpm dev`        -> http://localhost:5174 (localhost counts as a secure context)
// `pnpm dev:phone`  -> https://<lan-ip>:5174 with a self-signed cert, for testing on an Android phone
// `pnpm preview`    -> the production build, with the Garmin proxy, on the LAN
export default defineConfig(({ mode }) => ({
  base: './',
  plugins: [garminProxy(), serviceWorker(), ...(mode === 'https' ? [basicSsl()] : [])],
  server: { port: 5174 },
  preview: { port: 4174 },
}));
