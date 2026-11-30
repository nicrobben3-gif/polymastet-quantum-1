import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import {defineConfig} from 'vite';

export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: {
    // Keep a single React instance even if a dependency brings its own copy.
    dedupe: ['react', 'react-dom'],
  },
  server: {
    // AI Studio sets DISABLE_HMR to stop file watching from flickering during agent edits.
    hmr: process.env.DISABLE_HMR !== 'true',
    watch: process.env.DISABLE_HMR === 'true' ? null : {},
  },
});
