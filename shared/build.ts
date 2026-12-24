import { dirname, resolve } from 'node:path'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'

// Keep stylesheet lifetime tied to the client plugin on both host loaders.
const registerWithStyles = `(registration) => {
  const { meta, factory } = registration;
  if (meta) {
    const { stylesheets, ...rest } = meta();
    if (stylesheets && !registration.chunk) {
      registration.meta = () => rest;
      registration.factory = (require) => {
        const plugin = factory(require);
        return { ...plugin, apply(ctx, ...args) {
          ctx.effect(() => {
            const styles = Object.entries(stylesheets).map(([path, resource]) => {
              const style = document.createElement('style');
              style.dataset.bailianStylesheet = path;
              style.textContent = resource.text({ asset: require.asset });
              return style;
            });
            document.head.append(...styles);
            return () => styles.forEach(style => style.remove());
          }, 'bailian: client styles');
          return plugin.apply(ctx, ...args);
        }};
      };
    }
  }
  window.__ModuleLoader__.load(registration);
}`

export async function buildBailianPlugin(
  packageDir: string,
  hostEntries = ['src/index.ts', 'src/shared.ts'],
) {
  const harness = process.env.DSH_HARNESS_SOURCE
  if (!harness) throw new Error('Set DSH_HARNESS_SOURCE to the clean DSH source checkout')

  const require = createRequire(resolve(packageDir, 'package.json'))
  const manifest = require('./package.json')
  const ts: typeof import('typescript') = require('typescript')
  const preset = pathToFileURL(resolve(harness, 'packages/client/tsdown.client.ts'))
  const { clientBundle } = await import(preset.href)
  const harnessRequire = createRequire(preset)
  const { Rolldown } = await import(pathToFileURL(harnessRequire.resolve('tsdown')).href)
  const bundle = clientBundle(packageDir, hostEntries, {
    lib: {
      plugins: [{
        name: 'bailian-host-decorators',
        transform(code: string, id: string) {
          if (!id.endsWith('.ts') || !code.includes('@Remote')) return
          return ts.transpileModule(code, {
            fileName: id,
            compilerOptions: { target: ts.ScriptTarget.ES2024, module: ts.ModuleKind.ESNext },
          }).outputText
        },
      }],
    },
  })
  const alias = { zod: resolve(dirname(require.resolve('zod/package.json')), 'index.js'), ...(manifest.devDependencies.dompurify
    ? { dompurify: require.resolve('dompurify') } : {}) }
  return (options: Parameters<typeof bundle>[0]) => bundle(options).map((config: { platform?: string; plugins?: unknown[] }) => ({
    ...config,
    // The DSH browser preset embeds sources and build paths by default.
    sourcemap: false,
    tsconfig: resolve(packageDir, 'tsconfig.json'),
    ...(config.platform === 'browser' ? {
      alias,
      plugins: [...config.plugins ?? [], {
        name: 'bailian-client-styles',
        renderChunk(code: string, chunk: { isEntry: boolean }) {
          if (!code.includes('meta: () => ({ stylesheets:')) return
          if (!chunk.isEntry) throw new Error('Bailian stylesheet imports must be in the client entry')
          const callee = 'window.__ModuleLoader__.load'
          const start = code.indexOf(callee)
          if (start < 0) throw new Error('Missing DSH client registration')
          const output = new Rolldown.RolldownMagicString(code)
          output.overwrite(start, start + callee.length, `(${registerWithStyles})`)
          return output
        },
      }],
    } : {}),
  }))
}
