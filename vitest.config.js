import { defineConfig } from "vitest/config";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-pool-workers";

// Read once here in Node, then hand the parsed migrations to every test worker
// as a binding — `worker/test-setup.js` applies them. Reading from inside the
// worker isn't an option; there's no filesystem there.
const migrations = await readD1Migrations("./migrations");

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        compatibilityFlags: ["nodejs_compat"],
        bindings: {
          TEST_MIGRATIONS: migrations,
          BETTER_AUTH_SECRET: "test-better-auth-secret-0123456789",
          BETTER_AUTH_URL: "http://localhost",
          TURNSTILE_SITE_KEY: "1x00000000000000000000AA",
          TURNSTILE_SECRET_KEY: "1x0000000000000000000000000000000AA",
        },
      },
    }),
  ],
  // Mirror of wrangler.jsonc's alias. wrangler's alias config doesn't
  // propagate to vitest-pool-workers' Vite resolution, so we set it here too.
  // See worker/username-validator.js for why obscenity needs aliasing.
  // Inline/optimize obscenity for SSR so workerd never tries to resolve its
  // nested CJS requires via filesystem paths (which breaks when the repo path
  // contains spaces like "Application Support").
  resolve: {
    alias: {
      obscenity: "./node_modules/obscenity/dist/index.js",
    },
  },
  // Bundle obscenity with Vite so workerd never falls back to its CJS require
  // handler, which fails when the checkout path contains spaces (e.g.
  // "Application Support" encoded as "%20").
  test: {
    deps: {
      optimizer: {
        ssr: {
          enabled: true,
          include: ["obscenity"],
        },
      },
    },
    // Every test file gets its own ephemeral D1, so the schema is applied per
    // file rather than once globally.
    setupFiles: ["./worker/test-setup.js"],
    // Cap concurrent Miniflare/workerd instances so scrypt-heavy auth suites
    // (worker/auth.test.js, worker/mobile-auth.test.js) do not starve sibling
    // Durable Object tests past Vitest's 5s default timeout on high-core hosts.
    maxWorkers: 4,
    // Worker / DO tests use vitest-pool-workers (real bindings via
    // `cloudflare:test`). Pure-logic test files using `node:test` are run
    // separately via `node --test` — see the test script in package.json.
    // server/room-stats.test.js is pure helper math and lives on node:test.
    include: ["worker/**/*.test.js", "server/**/*.test.js"],
    exclude: [
      "**/node_modules/**",
      "server/room-stats.test.js",
      // Pure helpers run under node:test (see the test script in package.json);
      // vitest would load them with the wrong runner.
      "server/captcha.test.js",
    ],
  },
});
