import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';

// base '/app/' — the SPA is served by the existing Express server under /app,
// behind the same auth middleware as the classic UI.
// The filenames below are fixed, and browsers cache them for hours (the CDN sends
// max-age=14400), so a deploy reached an open tab only up to 4 hours later — and
// Step 2/3 send what the browser renders, so stale code could send stale emails.
// index.html is never cached (max-age=0), so stamping its asset links with a
// per-build version makes every deploy fetch the new bundle at once, while the
// files keep their stable names.
const BUILD_ID = Date.now().toString(36);
const versionAssets = (): Plugin => ({
  name: 'version-assets',
  apply: 'build',
  transformIndexHtml: {
    order: 'post',
    handler: (html) => html.replace(/(\/app\/assets\/app\.(?:js|css))"/g, `$1?v=${BUILD_ID}"`),
  },
});

export default defineConfig({
  plugins: [react(), versionAssets()],
  base: '/app/',
  build: {
    outDir: 'dist',
    // Stable, non-hashed filenames so index.html always references assets that
    // exist — immune to CDN caching index.html separately from the hashed bundle
    // (which caused 404s / MIME errors on Vercel).
    rollupOptions: {
      output: {
        entryFileNames: 'assets/app.js',
        chunkFileNames: 'assets/[name].js',
        assetFileNames: 'assets/app.[ext]',
      },
    },
  },
  server: {
    port: 5173,
    proxy: {
      // Same-origin proxy to the Express server so the outreach_auth cookie flows.
      '/api': 'http://localhost:3000',
      // In DEV ONLY, Vite rewrites the absolute hrefs in index.html to sit under
      // `base` — /css/style.css becomes /app/css/style.css. Nothing serves that,
      // so it fell through to the SPA fallback and came back as index.html with
      // Content-Type text/html; Chrome's strict MIME check then refuses to apply
      // it and the app renders with only the client's own stylesheets. These two
      // entries strip the /app prefix back off before forwarding to Express.
      // The production build is unaffected: dist/index.html keeps /css/style.css.
      '/app/css': { target: 'http://localhost:3000', rewrite: (p) => p.replace(/^\/app/, '') },
      '/app/js':  { target: 'http://localhost:3000', rewrite: (p) => p.replace(/^\/app/, '') },
      '/css': 'http://localhost:3000',
      // Serves /js/telemetry.js, which index.html loads by absolute path.
      '/js': 'http://localhost:3000',
      '/login': 'http://localhost:3000',
      '/logout': 'http://localhost:3000',
      '/sample-contacts.csv': 'http://localhost:3000',
    },
  },
});
