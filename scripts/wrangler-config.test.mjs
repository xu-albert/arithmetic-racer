import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { unstable_readConfig } from "wrangler";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const WRANGLER_CONFIG_PATH = join(REPO_ROOT, "wrangler.jsonc");
const WRANGLER_SCHEMA_PATH = join(REPO_ROOT, "node_modules/wrangler/config-schema.json");

function withCapturedWarnings(fn) {
  const warnings = [];
  const origWarn = console.warn;
  const origError = console.error;
  console.warn = (...args) => warnings.push(args.map(String).join(" "));
  console.error = (...args) => warnings.push(args.map(String).join(" "));
  try {
    return { result: fn(), warnings };
  } finally {
    console.warn = origWarn;
    console.error = origError;
  }
}

test("production wrangler config resolves observability.redact_query_string as true with no warnings", () => {
  const { result: config, warnings } = withCapturedWarnings(() =>
    unstable_readConfig({ config: WRANGLER_CONFIG_PATH })
  );

  assert.equal(config.name, "arithmetic-racer");
  assert.deepEqual(config.observability, {
    enabled: true,
    head_sampling_rate: 1,
    redact_query_string: true,
  });
  assert.deepEqual(warnings, []);
});

test("preview wrangler config resolves observability.redact_query_string as true with no warnings", () => {
  const { result: config, warnings } = withCapturedWarnings(() =>
    unstable_readConfig({ config: WRANGLER_CONFIG_PATH, env: "preview" })
  );

  assert.equal(config.name, "arithmetic-racer-preview");
  assert.deepEqual(config.observability, {
    enabled: true,
    head_sampling_rate: 1,
    redact_query_string: true,
  });
  assert.deepEqual(warnings, []);
});

test("installed Wrangler schema and validator enforce boolean observability.redact_query_string", () => {
  const schema = JSON.parse(readFileSync(WRANGLER_SCHEMA_PATH, "utf8"));
  assert.equal(
    schema.definitions?.Observability?.properties?.redact_query_string?.type,
    "boolean"
  );

  const dir = mkdtempSync(join(tmpdir(), "wrangler-config-test-"));
  const badConfigPath = join(dir, "wrangler.json");
  try {
    writeFileSync(
      badConfigPath,
      JSON.stringify({
        name: "redact-type-check",
        compatibility_date: "2026-05-06",
        observability: {
          enabled: true,
          redact_query_string: "yes",
        },
      })
    );
    assert.throws(
      () => unstable_readConfig({ config: badConfigPath }),
      /observability\.redact_query_string.*boolean/i
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("named env observability replaces top-level observability instead of merging redact_query_string", () => {
  // Guards why wrangler.jsonc must repeat redact_query_string inside env.preview:
  // Wrangler's inheritable() takes the named env's observability object verbatim.
  const dir = mkdtempSync(join(tmpdir(), "wrangler-env-test-"));
  const partialPreviewPath = join(dir, "wrangler.json");
  try {
    writeFileSync(
      partialPreviewPath,
      JSON.stringify({
        name: "inherit-check",
        compatibility_date: "2026-05-06",
        observability: {
          enabled: true,
          head_sampling_rate: 1,
          redact_query_string: true,
        },
        env: {
          preview: {
            name: "inherit-check-preview",
            observability: {
              enabled: true,
              head_sampling_rate: 1,
            },
          },
        },
      })
    );
    const previewConfig = unstable_readConfig({
      config: partialPreviewPath,
      env: "preview",
    });
    assert.equal(previewConfig.observability?.redact_query_string, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
