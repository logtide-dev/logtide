import { defineConfig } from 'vitest/config';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { svelteTesting } from '@testing-library/svelte/vite';
import { fileURLToPath } from 'url';
import path from 'path';

const __dirname = fileURLToPath(new URL('.', import.meta.url));

export default defineConfig({
  plugins: [
    svelte({ hot: false }),
    svelteTesting(),
  ],
  test: {
    globals: true,
    environment: 'jsdom',
    include: ['src/**/*.test.ts', 'tests/guards/**/*.guard.ts'],
    setupFiles: ['./src/test-setup.ts'],
  },
  resolve: {
    conditions: ['browser'],
    alias: {
      // Use fileURLToPath so paths with spaces are decoded correctly
      // (new URL().pathname encodes spaces as %20 which breaks Vite resolution)
      $lib: path.resolve(__dirname, 'src/lib'),
      // Subpath first: the bare alias below would otherwise swallow it.
      '@logtide/shared/password': path.resolve(__dirname, '../../packages/shared/src/password/index.ts'),
      '@logtide/shared': path.resolve(__dirname, '../../packages/shared/src/index.ts'),
      // $app/environment is a SvelteKit virtual module with no resolution under
      // plain vitest; point it at a stub so store/component tests can import it.
      '$app/environment': path.resolve(__dirname, 'src/test-stubs/app-environment.ts'),
      '$app/navigation': path.resolve(__dirname, 'src/test-stubs/app-navigation.ts'),
      '$app/state': path.resolve(__dirname, 'src/test-stubs/app-state.ts'),
      '$env/dynamic/public': path.resolve(__dirname, 'src/test-stubs/app-env.ts'),
      '$env/dynamic/private': path.resolve(__dirname, 'src/test-stubs/app-env.ts'),
    },
  },
});
