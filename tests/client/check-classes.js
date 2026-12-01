'use strict'

/** Checks that every glf- class used by className expressions exists in the CSS block. */

const fs = require('node:fs')
const path = require('node:path')

const file = path.resolve(__dirname, '..', '..', 'client.js')
const source = fs.readFileSync(file, 'utf8')

const cssStart = source.indexOf('const CSS = `')
if (cssStart === -1) throw new Error('CSS block not found')
const cssBodyStart = cssStart + 'const CSS = `'.length
const cssEnd = source.indexOf('\n`\n', cssBodyStart)
if (cssEnd === -1) throw new Error('CSS block end not found')
const css = source.slice(cssBodyStart, cssEnd)
const js = source.slice(cssEnd)

const defined = new Set()
const cssClassPattern = /\.(glf-[A-Za-z0-9_-]+)/g
let match = cssClassPattern.exec(css)
while (match !== null) {
  defined.add(match[1])
  match = cssClassPattern.exec(css)
}

// Every className: expression is a small JS expression of quoted literals and
// ternaries; collect all glf- tokens from its quoted strings.
const used = new Set()
const classNamePattern = /className:\s*([^,]+?)(?=\s*,\s*\n|\s*\}\))/g
let classMatch = classNamePattern.exec(js)
while (classMatch !== null) {
  const expression = classMatch[1]
  const stringPattern = /'([^']*)'/g
  let stringMatch = stringPattern.exec(expression)
  while (stringMatch !== null) {
    stringMatch[1].split(/\s+/).forEach(function (token) {
      if (token.indexOf('glf-') === 0) used.add(token)
    })
    stringMatch = stringPattern.exec(expression)
  }
  classMatch = classNamePattern.exec(js)
}

const missing = Array.from(used).filter(function (name) { return !defined.has(name) })
const unused = Array.from(defined).filter(function (name) { return !used.has(name) })

console.log('CSS classes defined: ' + defined.size)
console.log('glf- classes used by className: ' + used.size)
console.log('used but undefined: ' + JSON.stringify(missing))
console.log('defined but unused: ' + JSON.stringify(unused))
if (missing.length > 0) process.exit(1)
