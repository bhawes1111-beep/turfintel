// Assignment photo HEIC compatibility smoke.
//
//   node scripts/smoke-assignment-photo-heic.mjs

import { readFileSync } from 'fs'

let passed = 0
let failed = 0

function assert(condition, label) {
  if (condition) {
    passed++
    console.log(`  OK ${label}`)
  } else {
    failed++
    console.error(`  FAIL ${label}`)
  }
}

const helper = readFileSync('src/utils/attachments/prepareAttachmentFile.js', 'utf8')
const store = readFileSync('src/utils/attachments/attachmentsStore.js', 'utf8')
const worker = readFileSync('worker/api/attachments.js', 'utf8')
const packageJson = JSON.parse(readFileSync('package.json', 'utf8'))
const contentTypeWhitelist = worker.match(/const ALLOWED_CONTENT_TYPES = new Set\(\[[\s\S]*?\n\]\)/)?.[0] ?? ''

assert(packageJson.dependencies?.['heic-to'] === '^1.6.7',
  'maintained browser HEIC decoder is pinned in dependencies')
assert(/import\('heic-to\/csp'\)/.test(helper),
  'HEIC decoder is lazy-loaded from its CSP-safe entry point')
assert(/HEIC_CONTENT_TYPES/.test(helper) && /\(heic\|heif\)/.test(helper),
  'HEIC is detected from MIME type or file extension')
assert(/type:\s*'image\/jpeg'/.test(helper) && /quality:\s*0\.84/.test(helper),
  'HEIC output is a display-safe JPEG')
assert(/new File\(\[jpeg\], jpegFileName\(file\.name\)/.test(helper),
  'converted upload receives a .jpg File name')
assert(/const uploadFile = await prepareAttachmentFile\(file\)/.test(store),
  'every operational attachment passes through conversion before upload')
assert(/fd\.append\('file',\s+uploadFile, uploadFile\.name\)/.test(store),
  'multipart form sends the converted file and name')
assert(/HEIC\/HEIF photos must be converted to JPEG before upload/.test(worker),
  'Worker rejects raw HEIC from stale or non-browser clients')
assert(!contentTypeWhitelist.includes("'image/heic'") && !contentTypeWhitelist.includes("'image/heif'"),
  'raw HEIC is absent from the Worker content-type whitelist')

console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)
