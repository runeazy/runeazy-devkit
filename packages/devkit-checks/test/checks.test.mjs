import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

import { cloudTerms } from '../src/cloud-terms.mjs'
import { dependencyRule } from '../src/dependency-rule.mjs'

function repo(files) {
  const root = mkdtempSync(path.join(tmpdir(), 'devkit-'))
  execFileSync('git', ['init', '-q'], { cwd: root })
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true })
    writeFileSync(path.join(root, file), text)
  }
  execFileSync('git', ['add', '-A'], { cwd: root })
  return root
}
const quiet = () => {}

test('cloud-terms: init, then a new line fails and a removed one is stale', () => {
  const root = repo({ 'src/a.ts': 'const host = "x.run.app"\n', 'README.md': 'pubsub\n' })
  assert.equal(cloudTerms(root, ['--init'], quiet), 0)
  const base = JSON.parse(readFileSync(path.join(root, 'scripts/check-cloud-terms.baseline.json')))
  assert.deepEqual(base.files, { 'src/a.ts': 1 })

  writeFileSync(path.join(root, 'src/a.ts'), 'const host = "x.run.app"\nconst t = "pubsub"\n')
  assert.equal(cloudTerms(root, [], quiet), 1)

  writeFileSync(path.join(root, 'src/a.ts'), 'const host = process.env.HOST\n')
  assert.equal(cloudTerms(root, [], quiet), 1)
  assert.equal(cloudTerms(root, ['--prune'], quiet), 0)
})

const commit = (root) =>
  execFileSync(
    'git',
    ['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'base'],
    { cwd: root },
  )

test('cloud-terms --base: a renamed file keeps its count; growing it still fails', () => {
  const root = repo({ 'src/a.ts': 'const host = "x.run.app"\n' })
  assert.equal(cloudTerms(root, ['--init'], quiet), 0)
  execFileSync('git', ['add', '-A'], { cwd: root })
  commit(root)

  // The file moves, and its baseline entry with it: the same one line, so nothing grew.
  mkdirSync(path.join(root, 'pkg'), { recursive: true })
  execFileSync('git', ['mv', 'src/a.ts', 'pkg/a.ts'], { cwd: root })
  const baseline = path.join(root, 'scripts/check-cloud-terms.baseline.json')
  const moved = JSON.parse(readFileSync(baseline))
  moved.files = { 'pkg/a.ts': 1 }
  writeFileSync(baseline, JSON.stringify(moved, null, 2) + '\n')
  execFileSync('git', ['add', '-A'], { cwd: root })
  assert.equal(cloudTerms(root, ['--base=HEAD'], quiet), 0)

  // Raising the moved file's entry is still the baseline growing.
  writeFileSync(path.join(root, 'pkg/a.ts'), 'const host = "x.run.app"\nconst t = "pubsub"\n')
  moved.files = { 'pkg/a.ts': 2 }
  writeFileSync(baseline, JSON.stringify(moved, null, 2) + '\n')
  execFileSync('git', ['add', '-A'], { cwd: root })
  assert.equal(cloudTerms(root, ['--base=HEAD'], quiet), 1)
})

test('cloud-terms: allowTasks lets only Cloud Tasks through; exempt skips a file', () => {
  const root = repo({
    'runeazy-checks.json': JSON.stringify({
      cloudTerms: { allowTasks: ['tasks/**'], exempt: ['lessons/**'] },
    }),
    'tasks/q.ts': 'import { CloudTasksClient } from "@google-cloud/tasks"\n',
    'lessons/l.ts': 'pubsub cloudsql\n',
    'scripts/check-cloud-terms.baseline.json': '{"files":{}}\n',
  })
  assert.equal(cloudTerms(root, [], quiet), 0)
  writeFileSync(path.join(root, 'tasks/q.ts'), 'const a = "cloud tasks via pubsub"\n')
  assert.equal(cloudTerms(root, [], quiet), 1)
})

test('dependency-rule: path links out of the repo and checkouts fail; allow entries pass', () => {
  const files = {
    'package.json': JSON.stringify({
      name: 'root',
      workspaces: ['pkgs/*'],
      dependencies: {
        '@runeazy/node': 'file:../runeazy-sdk/node',
        '@runeazy/own': 'file:pkgs/own',
      },
    }),
    'pkgs/own/package.json': JSON.stringify({ name: '@runeazy/own' }),
    '.github/workflows/ci.yml':
      'steps:\n  - uses: actions/checkout@v7\n    with:\n      repository: runeazy/runeazy-sdk\n  - uses: runeazy/.github/.github/workflows/checks.yml@v1\n',
  }
  const root = repo(files)
  const lines = []
  assert.equal(
    dependencyRule(root, [], (l) => lines.push(l)),
    1,
  )
  assert.match(lines.join('\n'), /links outside the repository/)
  assert.match(lines.join('\n'), /checks out runeazy\/runeazy-sdk/)
  assert.doesNotMatch(lines.join('\n'), /@runeazy\/own/)

  writeFileSync(
    path.join(root, 'runeazy-checks.json'),
    JSON.stringify({
      dependencyRule: {
        allow: [
          { file: 'package.json', target: '@runeazy/node', reason: 'until 0.1.0' },
          {
            file: '.github/workflows/ci.yml',
            target: 'runeazy/runeazy-sdk',
            reason: 'until 0.1.0',
          },
        ],
      },
    }),
  )
  assert.equal(dependencyRule(root, [], quiet), 0)

  writeFileSync(path.join(root, '.github/workflows/ci.yml'), 'steps: []\n')
  assert.equal(dependencyRule(root, [], quiet), 1) // stale allow entry
})

test('dependency-rule: reject sibling paths and unpublished links, keep versioned consumers', () => {
  for (const spec of [
    'file:../other',
    'link:../other',
    'portal:../other',
    '../other',
    'file:vendor/local',
  ]) {
    const root = repo({
      'package.json': JSON.stringify({ dependencies: { '@runeazy/sample': spec } }),
    })
    const lines = []
    assert.equal(
      dependencyRule(root, [], (l) => lines.push(l)),
      1,
    )
    assert.match(lines.join('\n'), /package.json: @runeazy\/sample: .*published version/)
    writeFileSync(
      path.join(root, 'package.json'),
      JSON.stringify({ dependencies: { '@runeazy/sample': '^1.2.3' } }),
    )
    assert.equal(dependencyRule(root, [], quiet), 0)
  }
})

test('dependency-rule: reject literal imports across service roots, including nested services', () => {
  const file = 'suite/services/cart/src/index.ts'
  const good = `import { value } from '../types'
import { item } from '@example/orders'
// import { example } from '../../orders/example'
const sample = "require('../../orders/impl')"`
  const root = repo({ [file]: good, 'suite/services/orders/index.ts': 'export const item = 1' })
  assert.equal(dependencyRule(root, [], quiet), 0)
  for (const statement of [
    "import { item } from '../../orders'",
    "const x = require('../../orders/')",
    "import type { Item } from '../../orders/impl'",
    "export * from '../../orders/impl'",
    "const x = require('../../orders/impl')",
    "const x = import('../../orders/impl')",
    "type T = import('../../orders/impl').T",
    "import x = require('../../orders/impl')",
  ]) {
    writeFileSync(path.join(root, file), good + '\n' + statement)
    const lines = []
    assert.equal(
      dependencyRule(root, [], (l) => lines.push(l)),
      1,
    )
    assert.match(
      lines.join('\n'),
      /index.ts:5: .*crosses into suite\/services\/orders.*versioned package/,
    )
  }
})

test('dependency-rule: report only configured stale product fields in JSON and code', () => {
  const root = repo({
    'runeazy-checks.json': JSON.stringify({
      dependencyRule: { retiredProductIds: { old: 'current' }, sourceExempt: ['lessons/**'] },
    }),
    'products.json': '{"product_id":"old"}',
    'client.ts': "const productId = 'old'\nconst label = 'old'",
    'lessons/example.ts': "const productId = 'old'",
  })
  const lines = []
  assert.equal(
    dependencyRule(root, [], (l) => lines.push(l)),
    1,
  )
  assert.equal(
    lines.filter((l) => l.includes('Retired product ID "old". Use "current".')).length,
    2,
  )
  assert.doesNotMatch(lines.join('\n'), /lessons/)
  writeFileSync(path.join(root, 'products.json'), '{"product_id":"current"}')
  writeFileSync(path.join(root, 'client.ts'), "const x = {productId: 'current', label: 'old'}")
  assert.equal(dependencyRule(root, [], quiet), 0)
})

test('cloud-terms: an exempt lesson does not excuse a new provider dependency in code', () => {
  const root = repo({
    'runeazy-checks.json': JSON.stringify({ cloudTerms: { exempt: ['lessons/**'] } }),
    'scripts/check-cloud-terms.baseline.json': '{"files":{}}',
    'lessons/demo.ts': "import { Storage } from '@google-cloud/storage'",
    'src/store.ts': 'export const host = process.env.STORE_HOST',
  })
  assert.equal(cloudTerms(root, [], quiet), 0)
  writeFileSync(path.join(root, 'src/store.ts'), "import { Storage } from '@google-cloud/storage'")
  const lines = []
  assert.equal(
    cloudTerms(root, [], (l) => lines.push(l)),
    1,
  )
  assert.match(lines.join('\n'), /src\/store.ts: 1 lines, the baseline holds 0/)
  assert.doesNotMatch(lines.join('\n'), /lessons/)
})
