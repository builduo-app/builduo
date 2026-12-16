import { defineConfig } from 'vitest/config';

// The tests run full sign-in flows against a real local D1 (Miniflare's workerd), dozens of queries
// each: well under a second here, but past vitest's 5s default on a loaded CI runner.
export default defineConfig({
	test: { testTimeout: 30_000, hookTimeout: 30_000 },
});
