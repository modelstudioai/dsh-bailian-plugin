import { execFileSync } from 'node:child_process'
import { cp, mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

const root = resolve(import.meta.dirname, '..')
if (process.argv.length > 3 || process.argv[2]?.startsWith('--')) {
  throw new Error('Usage: node pack.mjs [output-directory]')
}
const name = 'dsh-bailian-plugin'
const readJson = async (file) => JSON.parse(await readFile(file, 'utf8'))
const { version, modules, dsh } = await readJson(join(import.meta.dirname, 'release.json'))
const roster = Object.entries(modules).map(([pkg, id]) => ({ pkg, id }))
if (!process.env.DSH_HARNESS_SOURCE) {
  throw new Error('Set DSH_HARNESS_SOURCE to the official DSH source checkout')
}
if (!process.env.DSH_RUNTIME_ROOT) {
  throw new Error('Set DSH_RUNTIME_ROOT to the npm prefix of the official DSH installation')
}
const runtimeScope = resolve(process.env.DSH_RUNTIME_ROOT, 'node_modules/@deepseek-ai')
const env = { ...process.env, DSH_HARNESS_SOURCE: resolve(process.env.DSH_HARNESS_SOURCE) }
const npm = (args, cwd) => execFileSync('npm', args, { cwd, env, stdio: 'inherit' })
const harnessRequire = createRequire(join(env.DSH_HARNESS_SOURCE, 'packages/client/tsdown.client.ts'))
const tsdown = join(dirname(harnessRequire.resolve('tsdown/package.json')), 'dist/run.mjs')

const manifests = []
for (const entry of await readdir(root, { withFileTypes: true })) {
  if (!entry.isDirectory() || !entry.name.startsWith('dsh-bailian-') || entry.name === 'dsh-bailian-plugin') continue
  const manifest = await readJson(join(root, entry.name, 'package.json'))
  if (manifest.name !== entry.name || !Object.hasOwn(modules, manifest.name)) {
    throw new Error(`Add ${entry.name} to release.json and use the directory name as its package name`)
  }
  manifests.push(manifest)
}
if (manifests.length === 0 || manifests.length !== Object.keys(modules).length) {
  throw new Error('release.json must list every feature once')
}
const sharedId = 'bailian-workspace'
const ids = [sharedId, ...roster.map(({ id }) => id)]
if (new Set(ids).size !== ids.length
  || ids.some(id => typeof id !== 'string' || !/^[a-z][a-z0-9-]*$/.test(id))) {
  throw new Error('release.json must list every feature once with a unique Cordis ID')
}

function mergeVersions(field) {
  const versions = new Map()
  for (const manifest of manifests) {
    for (const [dependency, version] of Object.entries(manifest[field] ?? {})) {
      const previous = versions.get(dependency)
      if (previous !== undefined && previous !== version) {
        throw new Error(`Conflicting ${field} for ${dependency}: ${previous} and ${version} (${manifest.name})`)
      }
      versions.set(dependency, version)
    }
  }
  return Object.fromEntries(versions)
}

const engines = mergeVersions('engines')
const runtime = await readJson(join(runtimeScope, 'dsh/package.json'))
if (runtime.name !== '@deepseek-ai/dsh') {
  throw new Error('DSH_RUNTIME_ROOT must contain the official @deepseek-ai/dsh package')
}
const destination = resolve(process.argv[2] ?? join(import.meta.dirname, 'dist'))
const peers = mergeVersions('peerDependencies')
// Declare the qualified hosts independently of the packages used to build the client.
engines.dsh = [...dsh.legacy, dsh.baseline, ...dsh.previews].join(' || ')
// The 0.2.1-rc.5 Desktop host ships Node 24.21.0.
engines.node = '^24.21.0 || >=26.13.1'
peers['@deepseek-ai/dsh-app-boot'] = '*'
peers['@deepseek-ai/dsh-atomic-write'] = '*'
for (const peer of Object.keys(peers)) {
  if (peer === '@deepseek-ai/dsh' || peer.startsWith('@deepseek-ai/dsh-')) peers[peer] = '*'
}
const notices = ['LICENSE', 'THIRD_PARTY_NOTICES.md']
const manifest = {
  name,
  version,
  description: '阿里云百炼 DSH 插件集成包',
  license: 'MIT',
  type: 'module',
  main: './lib/index.js',
  exports: {
    '.': './lib/index.js',
    './client': './lib/client.js',
    ...Object.fromEntries(roster.map(({ id }) => [`./${id}`, `./lib/${id}.js`])),
    './package.json': './package.json',
  },
  files: ['lib', 'cordis.patch.yml', ...notices],
  engines,
  dependencies: { ...mergeVersions('dependencies'), yaml: '^2.8.1' },
  peerDependencies: peers,
  peerDependenciesMeta: Object.assign({}, ...manifests.map(pkg => pkg.peerDependenciesMeta)),
  dsh: {
    bundle: { patch: './cordis.patch.yml' },
    client: {
      platform: 'web',
      inject: [...new Set(manifests.flatMap(pkg => pkg.dsh.client.inject))].sort(),
      ...Object.fromEntries(['external'].flatMap(field => {
        const values = [...new Set(manifests.flatMap(pkg => pkg.dsh.client[field] ?? []))].sort()
        return values.length ? [[field, values]] : []
      })),
    },
  },
}

const staging = await mkdtemp(join(tmpdir(), `${name}-`))
try {
  const stageRoot = join(staging, 'source')
  const stagePackage = join(stageRoot, name)
  await mkdir(join(stagePackage, 'src/client'), { recursive: true })
  for (const file of notices) await cp(join(root, file), join(stagePackage, file))
  // Stage the shared code with the selected features.
  for (const dir of ['shared', ...Object.keys(modules)]) {
    for (const file of ['src', 'package.json']) {
      const path = join(dir, file)
      await cp(join(root, path), join(stageRoot, path), { recursive: true })
    }
  }
  await cp(join(root, 'shared/build.ts'), join(stageRoot, 'shared/build.ts'))
  const write = (path, contents) => writeFile(join(stagePackage, path), contents)
  const writeManifest = (contents) => write('package.json', JSON.stringify(contents, null, 2) + '\n')
  await writeManifest({
    ...manifest,
    devDependencies: mergeVersions('devDependencies'),
    overrides: mergeVersions('overrides'),
  })
  // Install at the common ancestor so every staged source directory resolves the same dependencies.
  npm(['install', '--legacy-peer-deps', '--no-audit', '--no-fund'], stagePackage)
  await rename(join(stagePackage, 'node_modules'), join(staging, 'node_modules'))
  const stageScope = join(staging, 'node_modules/@deepseek-ai')
  await mkdir(stageScope)
  // npm can hoist these packages to the prefix or keep them under DSH itself.
  const nestedScope = join(runtimeScope, 'dsh/node_modules/@deepseek-ai')
  const nestedPackages = await readdir(nestedScope).catch(error => {
    if (error.code !== 'ENOENT') throw error
    return []
  })
  const runtimePackages = new Map((await readdir(runtimeScope)).map(pkg => [pkg, runtimeScope]))
  for (const pkg of nestedPackages) runtimePackages.set(pkg, nestedScope)
  for (const [pkg, scope] of runtimePackages) {
    await symlink(join(scope, pkg), join(stageScope, pkg), 'dir')
  }

  await write('tsconfig.json', JSON.stringify({
    compilerOptions: { target: 'ES2024', module: 'ESNext', moduleResolution: 'Bundler', jsx: 'react-jsx' },
  }))
  const hostEntries = ['src/index.ts', ...roster.map(({ id }) => `src/${id}.ts`)]
  await write('tsdown.config.ts', [
    "import { buildBailianPlugin } from '../shared/build.ts'",
    `export default await buildBailianPlugin(import.meta.dirname, ${JSON.stringify(hostEntries)})`,
    '',
  ].join('\n'))
  for (const file of ['index.ts', 'component-migration.ts']) {
    await cp(join(import.meta.dirname, 'src', file), join(stagePackage, 'src', file))
  }
  for (const { pkg, id } of roster) {
    await write(`src/${id}.ts`, `export * from '../../${pkg}/src/index.ts'\n`)
  }
  await write('src/client/index.ts', [
    "import type { Context } from '@deepseek-ai/cordis'",
    "import { mountBailianComponents } from '../../../shared/src/client-components.ts'",
    ...roster.map(({ pkg }, index) => `import * as feature${index} from '../../../${pkg}/src/client/index.ts'`),
    '',
    "export const inject = ['slots', 'configForms', 'connection', 'remote', 'remote.credentials']",
    'export function apply(ctx: Context) {',
    '  mountBailianComponents(ctx, [',
    ...roster.map(({ id }, index) =>
      `    { moduleName: ${JSON.stringify(name + '/' + id)}, plugin: feature${index}.feature },`),
    '  ])',
    '}',
    '',
  ].join('\n'))
  await write('cordis.patch.yml', JSON.stringify([{ insert: [
    // Keep the shared service active independently of the component switches.
    { id: sharedId, name, group: true, config: [] },
    ...roster.map(({ id }) => ({ id, name: `${name}/${id}` })),
  ] }], null, 2) + '\n')

  execFileSync(process.execPath, [
    '--experimental-transform-types', tsdown, '--config-loader', 'native',
  ], { cwd: stagePackage, env, stdio: 'inherit' })
  const lib = join(stagePackage, 'lib')
  for (const file of await readdir(lib, { recursive: true })) {
    if (file.endsWith('.map') || (/\.(?:[cm]?js|css)$/.test(file)
      && (await readFile(join(lib, file), 'utf8')).includes('sourceMappingURL='))) {
      throw new Error(`Unexpected source map in release output: ${file}`)
    }
  }
  await writeManifest(manifest)
  await mkdir(destination, { recursive: true })
  npm(['pack', '--pack-destination', destination], stagePackage)
} finally {
  await rm(staging, { recursive: true, force: true })
}
