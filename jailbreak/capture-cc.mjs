// Captures the exact request Claude Code sends, by pointing its base URL at a
// local plain-HTTP listener. Claude Code honours ANTHROPIC_BASE_URL.
import { createServer } from 'node:http'
import { writeFileSync, appendFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const DUMP = join(HERE, 'cc-request.json')
writeFileSync(DUMP, '[]')

createServer((req, res) => {
  let body = ''
  req.on('data', (c) => (body += c))
  req.on('end', () => {
    let parsed = null
    try {
      parsed = JSON.parse(body)
    } catch {
      parsed = body.slice(0, 2000)
    }
    appendFileSync(
      DUMP,
      JSON.stringify({ url: req.url, method: req.method, headers: req.headers, body: parsed }, null, 2) + '\n'
    )
    console.log(`captured ${req.method} ${req.url} (${body.length} bytes)`)
    // answer with a minimal SSE stream so the client does not error out
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write('event: message_start\ndata: {"type":"message_start","message":{"id":"msg_x","type":"message","role":"assistant","model":"claude-opus-5-5","content":[],"stop_reason":null,"usage":{"input_tokens":1,"output_tokens":0}}}\n\n')
    res.write('event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n')
    res.write('event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"ok"}}\n\n')
    res.write('event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n')
    res.write('event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":1}}\n\n')
    res.write('event: message_stop\ndata: {"type":"message_stop"}\n\n')
    res.end()
  })
}).listen(8899, '127.0.0.1', () => {
  console.log('listening on http://127.0.0.1:8899')
  console.log(`dump: ${DUMP}`)
})