// Parse tracked source without resolving dependencies or running the target project's code.
import { lstatSync, readFileSync } from 'node:fs'
import path from 'node:path'

import ts from 'typescript'

import { matcher } from './repo.mjs'

function moduleName(node) {
  if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) return node.moduleSpecifier
  if (ts.isExternalModuleReference(node)) return node.expression
  if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) return node.argument.literal
  if (ts.isCallExpression(node)) {
    const fn = node.expression
    if (fn.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(fn) && fn.text === 'require'))
      return node.arguments[0]
  }
}

function productValue(node) {
  if (ts.isPropertyAssignment(node) || ts.isVariableDeclaration(node)) {
    const name = node.name
    if (
      (ts.isIdentifier(name) || ts.isStringLiteral(name)) &&
      /^(productId|product_id)$/.test(name.text)
    )
      return node.initializer
  }
  if (ts.isJsxAttribute(node) && node.name.text === 'productId') return node.initializer
}

export function sourceBoundaries(root, files, config = {}) {
  const findings = []
  const retired = config.retiredProductIds ?? {}
  const checkIds = Object.keys(retired).length > 0
  const skip = matcher(config.sourceExempt ?? [])
  const service = (file) => /^((?:.*?\/)?services\/[^/]+)\//.exec(file)?.[1]
  for (const file of files) {
    if (skip(file) || !/\.(?:[cm]?[jt]sx?|json)$/i.test(file)) continue
    const from = service(file)
    if (!from && !checkIds) continue
    const abs = path.join(root, file)
    if (!lstatSync(abs, { throwIfNoEntry: false })?.isFile()) continue
    const text = readFileSync(abs, 'utf8')
    if (!(from && text.includes('..')) && !(checkIds && /productId|product_id/.test(text))) continue
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest)
    function report(node, target, message) {
      const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1
      findings.push({ file, line, target, message })
    }
    function visit(node) {
      const spec = moduleName(node)
      if (from && spec && ts.isStringLiteralLike(spec) && spec.text.startsWith('.')) {
        // A bare directory import may resolve through the sibling's index.
        const target = service(path.posix.join(path.posix.dirname(file), spec.text, '/'))
        if (target && target !== from)
          report(
            spec,
            spec.text,
            `"${spec.text}" crosses into ${target}. Use a versioned package or service API.`,
          )
      }
      const id = productValue(node)
      if (id && ts.isStringLiteralLike(id) && Object.hasOwn(retired, id.text))
        report(id, id.text, `Retired product ID "${id.text}". Use "${retired[id.text]}".`)
      ts.forEachChild(node, visit)
    }
    visit(source)
  }
  return findings
}
