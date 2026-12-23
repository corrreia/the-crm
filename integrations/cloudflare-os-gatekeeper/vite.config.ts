// Vite+ per-package settings, declared locally rather than re-exported from the submodule's shared
// gatekeeper config: that config reaches its sibling scripts through '../../scripts/', which
// resolves into the submodule for a package living there and at this repository's own scripts/ for
// one living here. The configurator build goes through cloudflare-os/ for the same reason, exactly
// as gatekeeper-microsoft365's does.

const ownDist = { pattern: '!dist/**', base: 'package' } as const

const vitestScratch = [
  { pattern: '!**/node_modules/.vite/**', base: 'workspace' },
  { pattern: '!**/node_modules/.vite-temp/**', base: 'workspace' },
  { pattern: '!**/.wrangler/**', base: 'workspace' },
] as const

export default {
  run: {
    tasks: {
      // Uncached: a cache hit restores archived outputs but never deletes files, so sourcemap
      // artifacts from an enabled-reporting build would survive a later disabled-reporting hit.
      'clean:error-reporting-artifacts': {
        command: 'node ../../cloudflare-os/scripts/clean-error-reporting-artifacts.ts .',
        cache: false,
      },
      // Transpiles src/configurator/*.tsx into the self-contained HTML each picker iframe loads.
      'build:configurator': {
        command: 'node ../../cloudflare-os/scripts/build-gatekeeper-configurator.ts .',
        dependsOn: ['clean:error-reporting-artifacts'],
        cache: {
          input: [
            { auto: true },
            // The builder reads its own outputs back to skip no-op writes, so automatic tracking
            // would fingerprint them and any run that changed them would refuse to cache.
            { pattern: '!**/src/generated/**', base: 'workspace' },
          ],
          output: ['src/generated/**'],
          env: ['VITE_FRONTEND_ERROR_REPORTING'],
        },
      },
      // Two passes, as upstream's: pure logic in Node, then the Durable Objects and sessions in
      // workerd. Both import the generated configurator modules (through the-crm.ts), so they are
      // built first.
      test: {
        command: ['vitest run', 'vitest run -c vitest.worker.config.ts'],
        dependsOn: ['build:configurator'],
        cache: {
          input: [{ auto: true }, ownDist, ...vitestScratch],
          output: [{ auto: true }, ownDist, ...vitestScratch],
        },
      },
      build: {
        command: 'tsc',
        dependsOn: ['build:configurator'],
        cache: {
          input: [{ auto: true }, ownDist],
          output: ['dist/**'],
        },
      },
    },
  },
}
