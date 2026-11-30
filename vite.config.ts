// vite.config.ts
import { fileURLToPath } from 'node:url';
import { defineConfig, normalizePath } from 'vite';
import react from '@vitejs/plugin-react';

const cardsPath = normalizePath(fileURLToPath(new URL('./src/data/cards.json', import.meta.url)));

export default defineConfig({
  plugins: [
    react(),
    {
      name: 'refresh-card-data',
      handleHotUpdate({ file, server }) {
        if (file !== cardsPath) return;
        server.ws.send('cards:data-changed');
        return [];
      },
    },
  ],
  // Use relative asset URLs so Electron can load the built app via file://
  base: './',
  build: { outDir: 'dist', emptyOutDir: true },
  server: { port: 5173 }
});
