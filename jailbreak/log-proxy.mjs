// Logging HTTPS proxy: records the exact request Claude Code sends so the
// difference from the plain harness is visible byte for byte.
//
//   node jailbreak/log-proxy.mjs        (in one shell)
//   $env:HTTPS_PROXY="http://127.0.0.1:8899"; claude -p "hi"
import { createServer } from 'node:http'
import { connect } from 'node:net'
import { appendFileSync, writeFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const DUMP = join(HERE, 'proxy-dump.log')
const PORT = 8899
writeFileSync(DUMP, '')

const server = createServer((req, res) => {
  // plain HTTP (rare) — log and forward
  appendFileSync(DUMP, `\n=== HTTP ${req.method} ${req.url}\n${JSON.stringify(req.headers, null, 1)}\n`)
  res.writeHead(501).end()
})

server.on('connect', (req, sock, head) => {
  // HTTPS: we can see the CONNECT target but not the encrypted body.
  appendFileSync(DUMP, `\n=== CONNECT ${req.url}\n${JSON.stringify(req.headers, null, 1)}\n`)
  const [host, port] = req.url.split(':')
  const up = connect(Number(port ?? 443), host, () => {
    sock.write('HTTP/1.1 200 Connection Established\r\n\r\n')
    if (head?.length) up.write(head)
    up.pipe(sock)
    sock.pipe(up)
  })
  up.on('error', () => sock.destroy())
  sock.on('error', () => up.destroy())
})

server.listen(PORT, '127.0.0.1', () => {
  console.log(`proxy on http://127.0.0.1:${PORT} — dump: ${DUMP}`)
  console.log('CONNECT targets only; bodies are TLS-encrypted.')
  console.log('Ctrl+C to stop.')
})