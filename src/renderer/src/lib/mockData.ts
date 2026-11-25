// Seed content for the browser preview (see mockApi.ts). Everything here is
// about one small, believable project (a Vite + React blog called Field Notes in
// C:/Users/you/projects/relay-site) so screenshots read like real work.

import type {
  AppSettings,
  Attachment,
  Block,
  Chat,
  ID,
  ModelInfo,
  PickedFile,
  ProviderConfig,
  ProviderDefinitionInfo,
  ProviderPreset,
  ScratchFile,
  TodoItem
} from '@shared/types'
import { KIMI_CODE_AUTH_FIELD, KIMI_CODE_PRESET } from '@shared/kimi-code'

export type ToolBlock = Extract<Block, { type: 'tool' }>

export const PROJECT = 'C:/Users/you/projects/relay-site'
export const USER_DATA = 'C:/Users/you/AppData/Roaming/Relay'

/** The seeded chat whose run is paused on a write_file approval. */
export const SEED_APPROVAL = { chatId: 'chat-rss', toolCallId: 'toolu_01RssWriteSeed' }

const MIN = 60_000
const HOUR = 60 * MIN
const DAY = 24 * HOUR

const md = (lines: string[]): string => lines.join('\n')

export function numbered(src: string): string {
  return src
    .replace(/\n+$/, '')
    .split('\n')
    .map((line, i) => `${String(i + 1).padStart(6)}\t${line}`)
    .join('\n')
}

export function lineCount(src: string): number {
  return src.replace(/\n+$/, '').split('\n').length
}

// Providers

const anthropicModels: ModelInfo[] = [
  { id: 'claude-opus-5-5', label: 'Claude Opus 5.5', contextWindow: 1_000_000, maxOutput: 128_000, vision: true, tools: true, reasoning: true },
  { id: 'claude-fable-5-1', label: 'Claude Fable 5.1', contextWindow: 1_000_000, maxOutput: 128_000, vision: true, tools: true, reasoning: true },
  { id: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5', contextWindow: 1_000_000, maxOutput: 128_000, vision: true, tools: true, reasoning: true },
  { id: 'claude-haiku-5-5', label: 'Claude Haiku 5.5', contextWindow: 1_000_000, maxOutput: 128_000, vision: true, tools: true, reasoning: true }
]

const openaiModels: ModelInfo[] = [
  { id: 'gpt-6.1-sol', label: 'GPT-6.1 Sol', contextWindow: 1_050_000, maxOutput: 128_000, vision: true, tools: true, reasoning: true },
  { id: 'gpt-6-astra', label: 'GPT-6 Astra', contextWindow: 1_050_000, maxOutput: 128_000, vision: true, tools: true, reasoning: true },
  { id: 'gpt-6-luna', label: 'GPT-6 Luna', contextWindow: 400_000, maxOutput: 128_000, vision: true, tools: true, reasoning: true }
]

const geminiModels: ModelInfo[] = [
  { id: 'gemini-3.8-flash', label: 'Gemini 3.8 Flash', contextWindow: 1_048_576, maxOutput: 65_536, vision: true, tools: true, reasoning: true },
  { id: 'gemini-3.1-pro-preview', label: 'Gemini 3.1 Pro (preview)', contextWindow: 1_048_576, maxOutput: 65_536, vision: true, tools: true, reasoning: true },
  { id: 'gemini-3.5-flash-lite', label: 'Gemini 3.5 Flash-Lite', contextWindow: 1_048_576, maxOutput: 65_536, vision: true, tools: true, reasoning: true }
]

const ollamaModels: ModelInfo[] = [
  { id: 'qwen3-coder:30b', label: 'qwen3-coder:30b', contextWindow: 262_144, tools: true },
  { id: 'gpt-oss:20b', label: 'gpt-oss:20b', contextWindow: 131_072, tools: true, reasoning: true }
]

/** Extra models a "Refresh models" on the Ollama provider discovers. */
export const OLLAMA_MORE: ModelInfo[] = [
  { id: 'llama3.2-vision:11b', label: 'llama3.2-vision:11b', contextWindow: 131_072, vision: true, tools: false }
]

export function providerDefinitions(): ProviderDefinitionInfo[] {
  return [
    {
      kind: 'anthropic',
      label: 'Anthropic',
      description: 'Claude models through the Messages API. Also works with Anthropic-compatible endpoints.',
      icon: 'asterisk',
      defaultBaseUrl: 'https://api.anthropic.com',
      baseUrlEditable: true,
      needsKey: true,
      keyUrl: 'https://platform.claude.com/settings/keys',
      docsUrl: 'https://platform.claude.com/docs/en/api/messages/create',
      canListModels: true,
      defaultModels: anthropicModels,
      extraFields: [
        {
          key: 'effort',
          label: 'Effort',
          type: 'select',
          default: 'high',
          help: 'How much the model thinks before answering. Higher is slower and costs more.',
          options: ['low', 'medium', 'high', 'xhigh', 'max'].map((v) => ({ value: v, label: v }))
        },
        {
          key: 'refusalFallback',
          label: 'Retry refusals on a fallback model',
          type: 'toggle',
          default: true,
          help: 'First-party API only.'
        }
      ]
    },
    {
      kind: 'openai',
      label: 'OpenAI',
      description: 'GPT models through the Responses API. Also used for Azure OpenAI and xAI.',
      icon: 'aperture',
      defaultBaseUrl: 'https://api.openai.com/v1',
      baseUrlEditable: true,
      needsKey: true,
      keyUrl: 'https://platform.openai.com/api-keys',
      docsUrl: 'https://platform.openai.com/docs/api-reference/responses',
      canListModels: true,
      defaultModels: openaiModels,
      extraFields: [
        {
          key: 'organization',
          label: 'Organization ID',
          type: 'text',
          placeholder: 'org-...',
          help: 'Only needed when your key belongs to more than one organization.'
        }
      ]
    },
    {
      kind: 'openai-compatible',
      label: 'OpenAI-compatible',
      description: 'Any server that speaks Chat Completions: LM Studio, OpenRouter, Groq, Mistral, DeepSeek, vLLM.',
      icon: 'plug',
      baseUrlEditable: true,
      needsKey: false,
      canListModels: true,
      defaultModels: [],
      extraFields: [
        {
          key: 'maxTokensField',
          label: 'Max tokens parameter',
          type: 'select',
          default: 'max_tokens',
          help: 'Newer servers expect max_completion_tokens.',
          options: [
            { value: 'max_tokens', label: 'max_tokens' },
            { value: 'max_completion_tokens', label: 'max_completion_tokens' }
          ]
        },
        { key: 'streamUsage', label: 'Ask for token usage while streaming', type: 'toggle', default: true },
        KIMI_CODE_AUTH_FIELD,
        {
          key: 'replayReasoning',
          label: 'Send reasoning back with tool results',
          type: 'toggle',
          default: false,
          help: 'Required by DeepSeek and Together reasoning models.'
        }
      ]
    },
    {
      kind: 'gemini',
      label: 'Google Gemini',
      description: 'Gemini models with a Google AI Studio key.',
      icon: 'gem',
      defaultBaseUrl: 'https://generativelanguage.googleapis.com',
      baseUrlEditable: false,
      needsKey: true,
      keyUrl: 'https://aistudio.google.com/apikey',
      docsUrl: 'https://ai.google.dev/api/generate-content',
      canListModels: true,
      defaultModels: geminiModels
    },
    {
      kind: 'ollama',
      label: 'Ollama',
      description: 'Models running on this computer. Nothing leaves your machine.',
      icon: 'server',
      defaultBaseUrl: 'http://127.0.0.1:11434',
      baseUrlEditable: true,
      needsKey: false,
      docsUrl: 'https://docs.ollama.com/api',
      canListModels: true,
      defaultModels: [],
      extraFields: [
        {
          key: 'numCtx',
          label: 'Context length',
          type: 'number',
          default: 0,
          help: "Tokens of context Ollama loads the model with. 0 uses each model's own limit; a lower number saves memory."
        },
        { key: 'keepAlive', label: 'Keep model loaded for', type: 'text', default: '10m', placeholder: '10m' }
      ]
    }
  ]
}

const m = (id: string, label?: string, more: Partial<ModelInfo> = {}): ModelInfo => ({ id, label, tools: true, ...more })

export function providerPresets(): ProviderPreset[] {
  return [
    structuredClone(KIMI_CODE_PRESET),
    {
      id: 'openai',
      kind: 'openai',
      label: 'OpenAI',
      description: 'GPT models (Responses API)',
      baseUrl: 'https://api.openai.com/v1',
      keyUrl: 'https://platform.openai.com/api-keys',
      defaultModels: openaiModels
    },
    {
      id: 'xai',
      kind: 'openai',
      label: 'xAI',
      description: 'Grok models (Responses API)',
      baseUrl: 'https://api.x.ai/v1',
      defaultModels: [m('grok-4.7', 'Grok 4.7', { reasoning: true, contextWindow: 500_000 }), m('grok-4.6', 'Grok 4.6', { reasoning: true })]
    },
    {
      id: 'gemini',
      kind: 'gemini',
      label: 'Google Gemini',
      description: 'AI Studio key',
      baseUrl: 'https://generativelanguage.googleapis.com',
      keyUrl: 'https://aistudio.google.com/apikey',
      defaultModels: geminiModels
    },
    {
      id: 'ollama',
      kind: 'ollama',
      label: 'Ollama',
      description: 'Local models',
      baseUrl: 'http://127.0.0.1:11434',
      defaultModels: []
    },
    {
      id: 'lmstudio',
      kind: 'openai-compatible',
      label: 'LM Studio',
      description: 'Local server',
      baseUrl: 'http://127.0.0.1:1234/v1',
      defaultModels: []
    },
    {
      id: 'openrouter',
      kind: 'openai-compatible',
      label: 'OpenRouter',
      description: 'Hundreds of models behind one key',
      baseUrl: 'https://openrouter.ai/api/v1',
      keyUrl: 'https://openrouter.ai/settings/keys',
      headers: { 'HTTP-Referer': 'https://github.com/Kjev0/Relay', 'X-OpenRouter-Title': 'Relay' },
      defaultModels: []
    },
    {
      id: 'groq',
      kind: 'openai-compatible',
      label: 'Groq',
      description: 'Fast inference for open models',
      baseUrl: 'https://api.groq.com/openai/v1',
      keyUrl: 'https://console.groq.com/keys',
      defaultModels: [m('openai/gpt-oss-120b'), m('llama-3.3-70b-versatile'), m('llama-3.1-8b-instant')]
    },
    {
      id: 'mistral',
      kind: 'openai-compatible',
      label: 'Mistral',
      description: 'Mistral AI platform',
      baseUrl: 'https://api.mistral.ai/v1',
      defaultModels: [m('mistral-large-latest', undefined, { vision: true }), m('mistral-small-latest')]
    },
    {
      id: 'deepseek',
      kind: 'openai-compatible',
      label: 'DeepSeek',
      description: 'DeepSeek V4 models',
      baseUrl: 'https://api.deepseek.com',
      defaultModels: [m('deepseek-v4-pro', undefined, { reasoning: true }), m('deepseek-flash', undefined, { reasoning: true })]
    }
  ]
}

export function seedProviders(now: number): ProviderConfig[] {
  return [
    {
      id: 'p-anthropic',
      kind: 'anthropic',
      name: 'Anthropic',
      enabled: true,
      hasKey: true,
      models: anthropicModels.filter((x) => x.id === 'claude-opus-5-5' || x.id === 'claude-sonnet-5-5'),
      extra: { effort: 'high', refusalFallback: true },
      createdAt: now - 12 * DAY
    },
    {
      id: 'p-ollama',
      kind: 'ollama',
      name: 'Ollama (local)',
      presetId: 'ollama',
      baseUrl: 'http://127.0.0.1:11434',
      enabled: true,
      hasKey: false,
      models: ollamaModels,
      extra: { numCtx: 0, keepAlive: '10m' },
      createdAt: now - 9 * DAY
    }
  ]
}

export function defaultSettings(): AppSettings {
  return {
    appearance: {
      mode: 'colorful',
      palette: 'nebula',
      theme: 'dark',
      glowBorder: { enabled: false, speed: 6, thickness: 3, comets: 1, hueMode: 'palette', intensity: 0.9 },
      animatedBackground: true,
      reduceMotion: 'system',
      glassMaterial: 'acrylic',
      glassScrim: 0.45,
      performanceMode: 'auto',
      uiScale: 1
    },
    agent: {
      defaultPermissionMode: 'ask',
      maxSteps: 50,
      maxTokens: 32000,
      effort: 'high',
      customInstructions: '',
      shell: 'auto',
      commandTimeoutSec: 120,
      enableWebFetch: false,
      useCustomSystemPrompt: false,
      extremeClassifierBypass: { enabled: false, targetDomain: 'engineering' },
      ultracode: {
        enabled: false,
        mode: 'both',
        instructionsMode: 'default',
        overwriteSystemPrompt: false,
        agentLimit: 4,
        scope: 'everything',
        allowedModels: [],
        allowedProviders: []
      },
      autoContinue: {
        enabled: false,
        prompt: 'Continue.',
        onDecline: false,
        maxContinues: 3
      },
      autoCompact: {
        enabled: true,
        thresholdPercent: 80,
        targetPercent: 15,
        onOverflow: true
      },
      collaboration: false,
      notifications: true
    },
    defaultFolders: [],
    recentFolders: [PROJECT],
    sidebarCollapsed: false,
    scratchpadOpen: true,
    skills: { disabled: [], includeClaudeCode: true },
    sshConnections: [],
    schemaVersion: 1
  }
}

// Custom instructions and skills for the preview

export function seedInstructions(): string {
  return [
    '# How I want you to work on relay-site',
    '',
    '## Project',
    '- Astro 5 site with a few React islands. Content lives in src/content/posts as markdown.',
    '- Package manager is pnpm. Never run npm or yarn, and never commit a package-lock.json.',
    '- Node 22 is the target. The site deploys from the main branch on every push.',
    '',
    '## Code style',
    '- TypeScript everywhere, strict mode. No `any` unless a comment says why.',
    '- Prefer small components. One component per file, named like the file.',
    '- CSS: plain CSS modules next to the component. No Tailwind, no CSS-in-JS.',
    '- Dates: always format with the helpers in src/lib/date.ts so the RSS feed and pages agree.',
    '',
    '## Before you change things',
    '1. Read the files you are about to touch, including their tests.',
    '2. Say in one or two sentences what you plan to change.',
    '3. Keep each change small enough to review in a minute.',
    '',
    '## Testing',
    '- Run `pnpm test` after edits and `pnpm build` before you say something is done.',
    '- If a test is flaky, tell me instead of retrying it until it passes.',
    '',
    '## Writing',
    '- Blog posts are written in plain English. Short sentences, no marketing words.',
    '- Headings in sentence case. Code samples must actually run.',
    '',
    '## Commits',
    '- Conventional commits (feat:, fix:, docs:, chore:).',
    '- One topic per commit. Write the body for someone reading it a year from now.',
    '',
    '## Things to leave alone',
    '- public/fonts and anything in vendor/.',
    '- The analytics snippet in src/layouts/Base.astro.',
    '',
    '## When unsure',
    '- Ask one clear question instead of guessing.',
    '- Put longer plans in the scratchpad (plan.md) and link to it.',
    ''
  ].join('\n')
}

export interface SeedSkill {
  name: string
  source: 'personal' | 'project' | 'claude'
  dir: string
  /** SKILL.md */
  text: string
  /** Other files in the skill folder, by relative path. */
  files?: Record<string, string>
}

export function seedSkills(): SeedSkill[] {
  const home = 'C:/Users/you'
  const data = `${home}/AppData/Roaming/Relay/skills`
  return [
    {
      name: 'release-notes',
      source: 'personal',
      dir: `${data}/release-notes`,
      text: [
        '---',
        'name: release-notes',
        'description: Drafts release notes from merged pull requests and commits since the last tag. Use it when the user asks for release notes, a changelog entry or "what changed".',
        '---',
        '',
        '# Release notes',
        '',
        '1. Find the last tag with `git describe --tags --abbrev=0`.',
        '2. List commits since then with `git log <tag>..HEAD --oneline`.',
        '3. Group them: Added, Changed, Fixed. Skip chore and docs commits.',
        '4. Write one line per change in plain words a user understands.',
        '5. Save the draft to the scratchpad as release-notes.md and show it.',
        '',
        'Use the wording rules in reference/style.md.',
        ''
      ].join('\n'),
      files: {
        'reference/style.md': '# Style' + '\n\n' + '- Past tense, user facing.' + '\n' + '- No ticket numbers in the text.' + '\n',
        'scripts/last-tag.ps1': 'git describe --tags --abbrev=0' + '\n'
      }
    },
    {
      name: 'post-checklist',
      source: 'personal',
      dir: `${data}/post-checklist`,
      text: [
        '---',
        'name: post-checklist',
        'description: Checks a blog post before publishing (front matter, links, images, reading time). Use it when the user wants a post reviewed or published.',
        '---',
        '',
        '# Post checklist',
        '',
        '- Front matter has title, date, description and tags.',
        '- Every link resolves; internal links use relative paths.',
        '- Images have alt text and live in src/assets/posts/<slug>/.',
        '- Reading time under 12 minutes, or split the post.',
        ''
      ].join('\n')
    },
    {
      name: 'pdf',
      source: 'claude',
      dir: `${home}/.claude/skills/pdf`,
      text: [
        '---',
        'name: pdf',
        'description: Reads, merges, splits and fills PDF files. Use it whenever a task involves a .pdf file.',
        '---',
        '',
        '# PDF',
        '',
        'Use the scripts in this folder. See reference.md for form filling.',
        ''
      ].join('\n')
    }
  ]
}

// Pickers (rotated through on each click)

export const PICK_FOLDERS: string[][] = [
  ['C:/Users/you/projects/relay-content'],
  ['C:/Users/you/projects/design-tokens', 'C:/Users/you/projects/shared-eslint-config'],
  ['C:/Users/you/Documents/site-drafts']
]

export const PICK_FILES: PickedFile[][] = [
  [{ path: 'C:/Users/you/Pictures/Screenshots/header-overlap-mobile.png', name: 'header-overlap-mobile.png', size: 198_442 }],
  [
    { path: `${PROJECT}/README.md`, name: 'README.md', size: 1_186 },
    { path: `${PROJECT}/package.json`, name: 'package.json', size: 1_093 }
  ],
  [{ path: 'C:/Users/you/Downloads/lighthouse-mobile.json', name: 'lighthouse-mobile.json', size: 412_904 }],
  [{ path: 'C:/Users/you/Documents/style-guide.pdf', name: 'style-guide.pdf', size: 2_301_117 }]
]

const MEDIA: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml',
  pdf: 'application/pdf',
  json: 'application/json',
  md: 'text/markdown',
  txt: 'text/plain',
  log: 'text/plain',
  csv: 'text/csv',
  html: 'text/html',
  css: 'text/css',
  js: 'text/javascript',
  mjs: 'text/javascript',
  ts: 'text/typescript',
  tsx: 'text/typescript',
  sql: 'text/plain'
}

export function mediaTypeOf(name: string): string {
  const ext = name.split('.').pop()?.toLowerCase() ?? ''
  return MEDIA[ext] ?? 'application/octet-stream'
}

export function kindOf(mediaType: string): Attachment['kind'] {
  if (mediaType.startsWith('image/')) return 'image'
  if (mediaType === 'application/pdf') return 'pdf'
  if (mediaType.startsWith('text/') || mediaType === 'application/json') return 'text'
  return 'binary'
}

/** A small phone-screenshot drawing standing in for image attachments. */
export function screenshotSvg(seed = 0): string {
  const grads = [
    ['#7c5cff', '#3aa0ff'],
    ['#d946ef', '#8b5cf6'],
    ['#22d3ee', '#3b82f6'],
    ['#ec4899', '#6366f1']
  ]
  const defs = [0, 1, 2]
    .map((i) => {
      const [a, b] = grads[(i + seed) % grads.length]
      return `<linearGradient id="g${i}" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${a}"/><stop offset="1" stop-color="${b}"/></linearGradient>`
    })
    .join('')
  const cards = [0, 1, 2]
    .map((i) => {
      const y = 96 + i * 200
      return (
        `<rect x="20" y="${y}" width="350" height="184" rx="14" fill="#1c1940"/>` +
        `<rect x="32" y="${y + 12}" width="326" height="112" rx="10" fill="url(#g${i})"/>` +
        `<rect x="32" y="${y + 138}" width="210" height="12" rx="6" fill="#d9d4ff"/>` +
        `<rect x="32" y="${y + 160}" width="280" height="9" rx="4.5" fill="#6f69a8"/>`
      )
    })
    .join('')
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="390" height="720" viewBox="0 0 390 720">` +
    `<defs>${defs}</defs>` +
    `<rect width="390" height="720" fill="#0f0d24"/>` +
    `<rect x="0" y="0" width="390" height="72" fill="#16133a"/>` +
    `<circle cx="36" cy="40" r="12" fill="#a78bfa"/>` +
    `<rect x="58" y="34" width="110" height="12" rx="6" fill="#e9e5ff"/>` +
    `<rect x="318" y="32" width="48" height="16" rx="8" fill="#2a2660"/>` +
    cards +
    `</svg>`
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`
}

// Project files that show up in tool calls

const LISTING: [kind: 'd' | 'f', size: number, path: string][] = [
  ['d', 0, '.github'],
  ['d', 0, '.github/workflows'],
  ['d', 0, 'content'],
  ['d', 0, 'content/posts'],
  ['d', 0, 'public'],
  ['f', 2_318, 'public/favicon.svg'],
  ['d', 0, 'scripts'],
  ['f', 1_268, 'scripts/prerender.mjs'],
  ['f', 1_002, 'scripts/posts.mjs'],
  ['d', 0, 'src'],
  ['f', 1_730, 'src/App.tsx'],
  ['d', 0, 'src/components'],
  ['d', 0, 'src/lib'],
  ['f', 412, 'src/main.tsx'],
  ['d', 0, 'src/styles'],
  ['f', 1_186, 'README.md'],
  ['f', 1_204, 'index.html'],
  ['f', 1_093, 'package.json'],
  ['f', 548, 'tsconfig.json'],
  ['f', 301, 'vite.config.ts']
]

/** list_dir result for the project (depth 1 or 2), in the tool's 'd|f size path' format. */
export function projectListing(depth = 1): { output: string; items: string[] } {
  const rows = LISTING.filter(([, , p]) => p.split('/').length <= depth)
  return {
    output: rows.map(([k, size, p]) => `${k} ${k === 'd' ? '-' : size} ${p}`).join('\n'),
    items: rows.map(([k, , p]) => (k === 'd' ? `${p}/` : p))
  }
}

const THEME_BEFORE = `import { useEffect, useState } from 'react'

export function ThemeToggle() {
  const [dark, setDark] = useState(false)

  useEffect(() => {
    const saved = localStorage.getItem('site-theme')
    setDark(saved === 'dark')
  }, [])

  useEffect(() => {
    document.documentElement.classList.toggle('dark', dark)
    localStorage.setItem('site-theme', dark ? 'dark' : 'light')
  }, [dark])

  return (
    <button className="theme-toggle" onClick={() => setDark((d) => !d)} aria-label="Toggle dark mode">
      {dark ? 'Light' : 'Dark'}
    </button>
  )
}
`

const THEME_AFTER = `import { useEffect, useState } from 'react'

export function ThemeToggle() {
  // index.html already applied the saved theme before first paint, so start from the page
  const [dark, setDark] = useState(() => document.documentElement.classList.contains('dark'))

  useEffect(() => {
    document.documentElement.classList.toggle('dark', dark)
    localStorage.setItem('site-theme', dark ? 'dark' : 'light')
  }, [dark])

  return (
    <button className="theme-toggle" onClick={() => setDark((d) => !d)} aria-label="Toggle dark mode">
      {dark ? 'Light' : 'Dark'}
    </button>
  )
}
`

const INDEX_BEFORE = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>Field Notes</title>
    <link rel="icon" href="/favicon.svg" />
    <link rel="stylesheet" href="/src/styles/global.css" />
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="/src/main.tsx"></script>
  </body>
</html>
`

const INDEX_AFTER = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <meta name="color-scheme" content="light dark" />
    <title>Field Notes</title>
    <script>
      // Runs before the stylesheet so a dark-mode reload never paints white first.
      const saved = localStorage.getItem('site-theme')
      const dark = saved ? saved === 'dark' : matchMedia('(prefers-color-scheme: dark)').matches
      document.documentElement.classList.toggle('dark', dark)
    </script>
    <link rel="icon" href="/favicon.svg" />
    <link rel="stylesheet" href="/src/styles/global.css" />
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="/src/main.tsx"></script>
  </body>
</html>
`

const POSTS_BEFORE = md([
  "import fg from 'fast-glob'",
  "import matter from 'gray-matter'",
  "import { readFile } from 'node:fs/promises'",
  "import path from 'node:path'",
  '',
  '// Loads every post in dir. Used by prerender.mjs.',
  'export async function loadPosts(dir) {',
  "  const files = await fg(path.join(path.resolve(dir), '*.md'))",
  '  if (files.length === 0) throw new Error(`No posts found in ${dir}`)',
  '  return Promise.all(',
  '    files.map(async (file) => {',
  "      const { data, content } = matter(await readFile(file, 'utf8'))",
  '      return {',
  "        slug: path.basename(file, '.md'),",
  '        title: data.title,',
  '        date: new Date(data.date),',
  "        summary: data.summary ?? '',",
  '        draft: data.draft === true,',
  '        content',
  '      }',
  '    })',
  '  )',
  '}',
  ''
])

const POSTS_AFTER = POSTS_BEFORE.replace(
  "  const files = await fg(path.join(path.resolve(dir), '*.md'))",
  [
    '  // fast-glob reads backslashes as escapes, so a Windows path from path.join matched nothing',
    "  const files = await fg(fg.convertPathToPattern(path.resolve(dir)) + '/*.md')"
  ].join('\n')
).replace('Used by prerender.mjs.', 'Used by prerender.mjs and build-rss.mjs.')

export const RSS_PATH = 'scripts/build-rss.mjs'

export const RSS_SCRIPT = md([
  '// Writes dist/rss.xml from the markdown posts. Runs after vite build.',
  "import { writeFile } from 'node:fs/promises'",
  "import { loadPosts } from './posts.mjs'",
  '',
  "const SITE_URL = process.env.SITE_URL ?? 'http://localhost:4173'",
  'const escape = (s) =>',
  "  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\"/g, '&quot;')",
  '',
  "const posts = (await loadPosts('content/posts'))",
  '  .filter((p) => !p.draft)',
  '  .sort((a, b) => b.date - a.date)',
  '  .slice(0, 20)',
  '',
  'const items = posts',
  '  .map((p) => {',
  '    const url = `${SITE_URL}/posts/${p.slug}/`',
  '    return [',
  "      '    <item>',",
  '      `      <title>${escape(p.title)}</title>`,',
  '      `      <link>${url}</link>`,',
  '      `      <guid>${url}</guid>`,',
  '      `      <pubDate>${p.date.toUTCString()}</pubDate>`,',
  '      `      <description>${escape(p.summary)}</description>`,',
  "      '    </item>'",
  "    ].join('\\n')",
  '  })',
  "  .join('\\n')",
  '',
  'const xml = `<?xml version="1.0" encoding="UTF-8"?>',
  '<rss version="2.0">',
  '  <channel>',
  '    <title>Field Notes</title>',
  '    <link>${SITE_URL}/</link>',
  '    <description>Notes on building small websites</description>',
  '${items}',
  '  </channel>',
  '</rss>',
  '`',
  '',
  "await writeFile('dist/rss.xml', xml)",
  'console.log(`rss.xml: ${posts.length} posts`)',
  ''
])

const BUILD_OK = md([
  '> field-notes@0.4.0 build',
  '> tsc -b && vite build && node scripts/prerender.mjs',
  '',
  'vite v7.3.7 building for production...',
  'transforming...',
  '✓ 48 modules transformed.',
  'rendering chunks...',
  'computing gzip size...',
  'dist/index.html                   1.31 kB | gzip:  0.66 kB',
  'dist/assets/index-Bq3x9KfD.css    6.84 kB | gzip:  2.11 kB',
  'dist/assets/index-C7mRk2aE.js   148.22 kB | gzip: 47.90 kB',
  '✓ built in 1.84s',
  'prerendered 12 posts to dist/posts/'
])

const BUILD_WIN_OK = md([
  '> field-notes@0.4.0 build',
  '> tsc -b && vite build && node scripts/prerender.mjs',
  '',
  'vite v7.3.7 building for production...',
  'transforming...',
  '✓ 46 modules transformed.',
  'rendering chunks...',
  'computing gzip size...',
  'dist/index.html                   1.04 kB | gzip:  0.55 kB',
  'dist/assets/index-DfQ2v8Lm.css    6.71 kB | gzip:  2.08 kB',
  'dist/assets/index-B1n9cR4s.js   147.60 kB | gzip: 47.62 kB',
  '✓ built in 2.11s',
  'prerendered 12 posts to dist/posts/'
])

const BUILD_LOG = md([
  'PS C:\\Users\\you\\projects\\relay-site> npm run build',
  '',
  '> field-notes@0.4.0 build',
  '> tsc -b && vite build && node scripts/prerender.mjs',
  '',
  'vite v7.3.7 building for production...',
  '✓ 46 modules transformed.',
  '✓ built in 2.03s',
  'file:///C:/Users/you/projects/relay-site/scripts/posts.mjs:9',
  '  if (files.length === 0) throw new Error(`No posts found in ${dir}`)',
  '                                ^',
  '',
  'Error: No posts found in content/posts',
  '    at loadPosts (file:///C:/Users/you/projects/relay-site/scripts/posts.mjs:9:35)',
  '    at async main (file:///C:/Users/you/projects/relay-site/scripts/prerender.mjs:14:17)',
  '',
  'Node.js v24.11.0',
  ''
])

// Chats

function todayAt(now: number, ago: number, floorMinutes: number): number {
  const start = new Date(now)
  start.setHours(0, 0, 0, 0)
  return Math.max(now - ago, start.getTime() + floorMinutes * MIN)
}

function dayAt(now: number, daysAgo: number, hour: number, minute: number): number {
  const d = new Date(now)
  d.setHours(0, 0, 0, 0)
  d.setDate(d.getDate() - daysAgo)
  return d.getTime() + hour * HOUR + minute * MIN
}

/** TodoItem[] in the todo_write tool's input shape (snake_case active_form). */
export const toWire = (todos: TodoItem[]) =>
  todos.map((t) => ({ content: t.content, status: t.status, ...(t.activeForm ? { active_form: t.activeForm } : {}) }))

function toolBlock(
  step: number,
  id: string,
  name: string,
  input: Record<string, unknown>,
  at: number,
  rest: Partial<ToolBlock> = {}
): ToolBlock {
  return { type: 'tool', step, id, name, input, status: 'done', startedAt: at, endedAt: at + 400, ...rest }
}

function darkModeChat(now: number): Chat {
  const end = todayAt(now, 18 * MIN, 2)
  const t0 = end - 95_000
  const todos: TodoItem[] = [
    { content: 'Find where the theme class is applied', status: 'completed', activeForm: 'Finding where the theme class is applied' },
    { content: 'Set the theme in index.html before first paint', status: 'completed', activeForm: 'Setting the theme before first paint' },
    { content: 'Start ThemeToggle from the applied theme', status: 'completed', activeForm: 'Updating ThemeToggle' },
    { content: 'Run the production build', status: 'completed', activeForm: 'Running the production build' }
  ]
  const listing = projectListing(2)
  const blocks: Block[] = [
    { type: 'text', step: 0, text: "I'll check how the theme gets applied when the page loads." },
    toolBlock(0, 'toolu_01DmList', 'list_dir', { path: PROJECT, depth: 2 }, t0 + 6_000, {
      output: listing.output,
      display: { kind: 'list', items: listing.items }
    }),
    toolBlock(0, 'toolu_01DmReadToggle', 'read_file', { path: 'src/components/ThemeToggle.tsx' }, t0 + 7_000, {
      output: numbered(THEME_BEFORE),
      display: { kind: 'file', path: 'src/components/ThemeToggle.tsx', language: 'tsx', preview: THEME_BEFORE }
    }),
    toolBlock(0, 'toolu_01DmReadIndex', 'read_file', { path: 'index.html' }, t0 + 7_200, {
      output: numbered(INDEX_BEFORE),
      display: { kind: 'file', path: 'index.html', language: 'html', preview: INDEX_BEFORE }
    }),
    {
      type: 'text',
      step: 1,
      text: md([
        'The `dark` class is only added inside a `useEffect`, and effects run after the browser has painted, so every reload shows the light theme for a frame or two. The second effect also writes `light` to storage on mount, before the saved value is read back.',
        '',
        "I'll set the class from a small inline script in `<head>` and let the toggle start from whatever that script applied."
      ])
    },
    toolBlock(1, 'toolu_01DmTodo1', 'todo_write', {
      todos: toWire(
        todos.map((t, i): TodoItem => ({ ...t, status: i === 0 ? 'completed' : i === 1 ? 'in_progress' : 'pending' }))
      )
    }, t0 + 21_000, { output: 'Todo list updated (4 items).' }),
    toolBlock(1, 'toolu_01DmEditIndex', 'edit_file', {
      path: 'index.html',
      old_string: '    <title>Field Notes</title>\n',
      new_string: INDEX_AFTER.slice(INDEX_AFTER.indexOf('    <meta name="color-scheme"'), INDEX_AFTER.indexOf('    <link rel="icon"'))
    }, t0 + 34_000, {
      output: 'Updated index.html (1 replacement, +7 lines).',
      display: { kind: 'diff', path: 'index.html', before: INDEX_BEFORE, after: INDEX_AFTER }
    }),
    toolBlock(1, 'toolu_01DmEditToggle', 'edit_file', {
      path: 'src/components/ThemeToggle.tsx',
      old_string: THEME_BEFORE.slice(THEME_BEFORE.indexOf('  const [dark'), THEME_BEFORE.indexOf('  useEffect(() => {\n    document')),
      new_string: THEME_AFTER.slice(THEME_AFTER.indexOf('  // index.html'), THEME_AFTER.indexOf('  useEffect(() => {\n    document'))
    }, t0 + 41_000, {
      output: 'Updated src/components/ThemeToggle.tsx (1 replacement, -5 lines).',
      display: { kind: 'diff', path: 'src/components/ThemeToggle.tsx', before: THEME_BEFORE, after: THEME_AFTER }
    }),
    toolBlock(2, 'toolu_01DmBuild', 'run_command', {
      command: 'npm run build',
      description: 'Build the site to check for errors',
      cwd: PROJECT
    }, t0 + 58_000, {
      endedAt: t0 + 62_400,
      output: `Exit code 0\n${BUILD_OK}`,
      display: { kind: 'command', command: 'npm run build', cwd: PROJECT, exitCode: 0, stdout: BUILD_OK, stderr: '' }
    }),
    toolBlock(2, 'toolu_01DmTodo2', 'todo_write', { todos: toWire(todos) }, t0 + 63_000, {
      output: 'Todo list updated (4 items).'
    }),
    {
      type: 'text',
      step: 3,
      text: md([
        'Fixed. The flash came from the theme being applied in a `useEffect`, which only runs after the first paint.',
        '',
        '**What changed**',
        '',
        '- `index.html`: an inline script reads `site-theme` from localStorage, falls back to the OS setting, and sets the `dark` class before the stylesheet loads. I also added `<meta name="color-scheme">` so scrollbars and form controls match.',
        '- `ThemeToggle.tsx`: the initial state now comes from the class already on `<html>`, so React agrees with the page on the first render. The mount effect that briefly saved `light` is gone.',
        '',
        'The production build passes (1.84 s, no new warnings).',
        '',
        'One thing to keep in mind: the script has to stay inline and undeferred. If you add a Content Security Policy later, it needs a hash for this script, or the flash comes back.'
      ])
    }
  ]
  return {
    id: 'chat-darkmode',
    title: 'Fix dark mode flash on first load',
    createdAt: t0,
    updatedAt: end,
    pinned: false,
    providerId: 'p-anthropic',
    modelId: 'claude-opus-5-5',
    permissionMode: 'ask',
    folders: [PROJECT],
    attachments: [],
    messages: [
      {
        id: 'm-dm-1',
        role: 'user',
        createdAt: t0,
        text: "When I reload the site in dark mode there's a white flash before the theme kicks in. Can you fix it? The toggle is in src/components/ThemeToggle.tsx.",
        attachmentIds: []
      },
      {
        id: 'm-dm-2',
        role: 'assistant',
        createdAt: t0 + 4_000,
        providerId: 'p-anthropic',
        model: 'claude-opus-5-5',
        blocks,
        status: 'done',
        usage: { inputTokens: 21_840, outputTokens: 1_412, cacheReadTokens: 15_360 }
      }
    ],
    alwaysAllow: [],
    todos,
    schemaVersion: 1
  }
}

export const RSS_TODOS_WAITING: TodoItem[] = [
  { content: 'Read how posts are loaded', status: 'completed', activeForm: 'Reading how posts are loaded' },
  { content: 'Write scripts/build-rss.mjs', status: 'in_progress', activeForm: 'Writing the RSS build script' },
  { content: 'Add the feed link to index.html', status: 'pending', activeForm: 'Adding the feed link' }
]

export const RSS_TODOS_DONE: TodoItem[] = RSS_TODOS_WAITING.map((t, i): TodoItem => (i === 1 ? { ...t, status: 'completed' } : t))

export const RSS_DONE_TEXT = md([
  'Created `scripts/build-rss.mjs`. It reuses `loadPosts()`, skips drafts, keeps the 20 newest posts and writes `dist/rss.xml` with absolute links based on `SITE_URL`.',
  '',
  'To run it on every build, extend the build script in `package.json`:',
  '',
  '```json',
  '"build": "tsc -b && vite build && node scripts/prerender.mjs && node scripts/build-rss.mjs"',
  '```',
  '',
  'Set `SITE_URL` in your deploy settings, otherwise the links point at `localhost:4173`. I have not added the `<link rel="alternate" type="application/rss+xml">` tag to `index.html` yet. Want me to do that and update `package.json`?'
])

export const rssDeniedText = (feedback: string): string =>
  md([
    `Understood, I did not create \`${RSS_PATH}\`. You said: "${feedback}"`,
    '',
    'I will wait for your direction before touching the build. If you want the feed generated by a Vite plugin instead of a separate script, I can sketch that next.'
  ])

function rssChat(now: number): Chat {
  const t0 = todayAt(now, 52 * MIN, 1) - 70_000
  const postsList = [
    'content/posts/2026-09-28-small-sites.md',
    'content/posts/2026-09-14-css-grid-notes.md',
    'content/posts/2026-08-30-self-hosting-fonts.md',
    'content/posts/2026-08-11-image-sizes.md',
    'content/posts/2026-07-24-writing-weekly.md'
  ]
  const blocks: Block[] = [
    { type: 'text', step: 0, text: "I'll check how posts are loaded at build time so the feed uses the same data." },
    toolBlock(0, 'toolu_01RssRead', 'read_file', { path: 'scripts/posts.mjs' }, t0 + 5_000, {
      output: numbered(POSTS_AFTER),
      display: { kind: 'file', path: 'scripts/posts.mjs', language: 'js', preview: POSTS_AFTER }
    }),
    toolBlock(0, 'toolu_01RssGlob', 'glob', { pattern: 'content/posts/*.md' }, t0 + 5_200, {
      output: postsList.map((p) => `${PROJECT}/${p}`).join('\n') + '\n(7 more)',
      display: { kind: 'list', items: [...postsList, '(7 more)'] }
    }),
    {
      type: 'text',
      step: 1,
      text: md([
        'Every post has `title`, `date` and `summary` in its front matter, and `loadPosts()` already parses them for the prerender step. A separate script that runs after `vite build` keeps the feed out of the client bundle.'
      ])
    },
    toolBlock(1, 'toolu_01RssTodo', 'todo_write', { todos: toWire(RSS_TODOS_WAITING) }, t0 + 30_000, {
      output: 'Todo list updated (3 items).'
    }),
    {
      type: 'tool',
      step: 1,
      id: SEED_APPROVAL.toolCallId,
      name: 'write_file',
      input: { path: RSS_PATH, content: RSS_SCRIPT },
      status: 'awaiting_approval',
      startedAt: t0 + 66_000,
      display: { kind: 'diff', path: RSS_PATH, before: '', after: RSS_SCRIPT }
    }
  ]
  return {
    id: SEED_APPROVAL.chatId,
    title: 'RSS feed for the blog',
    createdAt: t0,
    updatedAt: t0 + 70_000,
    pinned: false,
    providerId: 'p-anthropic',
    modelId: 'claude-opus-5-5',
    permissionMode: 'ask',
    folders: [PROJECT],
    attachments: [],
    messages: [
      {
        id: 'm-rss-1',
        role: 'user',
        createdAt: t0,
        text: 'Add an RSS feed for the blog. Posts are markdown files in content/posts with front matter, and the feed should be generated at build time.',
        attachmentIds: []
      },
      {
        id: 'm-rss-2',
        role: 'assistant',
        createdAt: t0 + 3_000,
        providerId: 'p-anthropic',
        model: 'claude-opus-5-5',
        blocks,
        status: 'streaming'
      }
    ],
    alwaysAllow: [],
    todos: RSS_TODOS_WAITING,
    schemaVersion: 1
  }
}

function lazyImagesChat(now: number): Chat {
  const t0 = dayAt(now, 1, 16, 40)
  const shot: Attachment = {
    id: 'att-postlist-shot',
    name: 'post-list-mobile.png',
    path: `${USER_DATA}/attachments/chat-lazyimg/post-list-mobile.png`,
    originalPath: 'C:/Users/you/Pictures/Screenshots/post-list-mobile.png',
    mediaType: 'image/png',
    size: 284_113,
    kind: 'image',
    addedAt: t0 - 20_000
  }
  const answer = md([
    'You do not need a library for this. Browsers lazy-load images natively, so the change is a few attributes on the `<img>` in `PostCard`:',
    '',
    '```tsx',
    'export function PostCard({ post, index }: { post: Post; index: number }) {',
    '  const first = index === 0',
    '  return (',
    '    <article className="post-card">',
    '      <img',
    '        src={post.cover}',
    '        alt=""',
    '        width={640}',
    '        height={360}',
    "        loading={first ? 'eager' : 'lazy'}",
    "        fetchPriority={first ? 'high' : 'auto'}",
    '        decoding="async"',
    '      />',
    '      <h2>{post.title}</h2>',
    '      <p>{post.summary}</p>',
    '    </article>',
    '  )',
    '}',
    '```',
    '',
    'A few details matter more than the attribute itself:',
    '',
    '1. **Keep the first cover eager.** It is usually the Largest Contentful Paint element, and lazy-loading it makes LCP worse, which is what Lighthouse would flag next.',
    '2. **Set `width` and `height`.** Without them the cards jump as images arrive. They only fix the aspect ratio; CSS can still size the image with `width: 100%; height: auto`.',
    '3. **`alt=""` is right for these covers**, because the title right below already says what the post is.',
    '4. In your screenshot the covers are served at 1600 px for a 390 px screen. A 640 px copy in `public/covers/` (or a `srcset`) will save more bytes than lazy-loading does.',
    '',
    'Want me to apply this to `src/components/PostCard.tsx`?'
  ])
  return {
    id: 'chat-lazyimg',
    title: 'Lazy-load images in the post list',
    createdAt: t0,
    updatedAt: t0 + 6 * MIN,
    pinned: false,
    providerId: 'p-anthropic',
    modelId: 'claude-sonnet-5-5',
    permissionMode: 'ask',
    folders: [PROJECT, 'C:/Users/you/Pictures/site-covers'],
    attachments: [shot],
    messages: [
      {
        id: 'm-li-1',
        role: 'user',
        createdAt: t0,
        text: "The post list on mobile loads every cover image up front (screenshot attached), and Lighthouse flags it. What's the simplest way to lazy-load them without adding a library?",
        attachmentIds: [shot.id]
      },
      {
        id: 'm-li-2',
        role: 'assistant',
        createdAt: t0 + 3_000,
        providerId: 'p-anthropic',
        model: 'claude-sonnet-5-5',
        blocks: [
          {
            type: 'reasoning',
            step: 0,
            text: 'No dependency wanted, so native loading="lazy" covers it. The first card is above the fold and likely the LCP image, so it should stay eager. The screenshot also shows oversized covers, worth mentioning.'
          },
          { type: 'text', step: 0, text: answer }
        ],
        status: 'done',
        usage: { inputTokens: 3_918, outputTokens: 612 }
      },
      {
        id: 'm-li-3',
        role: 'user',
        createdAt: t0 + 5 * MIN,
        text: 'Does loading="lazy" work in Safari?',
        attachmentIds: []
      },
      {
        id: 'm-li-4',
        role: 'assistant',
        createdAt: t0 + 5 * MIN + 2_000,
        providerId: 'p-anthropic',
        model: 'claude-sonnet-5-5',
        blocks: [
          {
            type: 'text',
            step: 0,
            text: md([
              'Yes. Safari has supported `loading="lazy"` on images since 15.4, released in March 2022, so every browser your visitors are likely to use handles it.',
              '',
              'Browsers that ignore the attribute simply load the image right away, so there is no fallback to write.'
            ])
          }
        ],
        status: 'done',
        usage: { inputTokens: 4_702, outputTokens: 71 }
      }
    ],
    alwaysAllow: [],
    todos: [],
    schemaVersion: 1
  }
}

function windowsBuildChat(now: number): Chat {
  const t0 = dayAt(now, 5, 11, 5)
  const log: Attachment = {
    id: 'att-build-log',
    name: 'build-error.log',
    path: `${USER_DATA}/attachments/chat-winbuild/build-error.log`,
    originalPath: 'C:/Users/you/Desktop/build-error.log',
    mediaType: 'text/plain',
    size: BUILD_LOG.length,
    kind: 'text',
    addedAt: t0 - 15_000
  }
  const grepOut = md([
    `${PROJECT}/scripts/posts.mjs:1:import fg from 'fast-glob'`,
    `${PROJECT}/scripts/posts.mjs:8:  const files = await fg(path.join(path.resolve(dir), '*.md'))`
  ])
  const blocks: Block[] = [
    {
      type: 'text',
      step: 0,
      text: 'The log shows Vite finishing and the prerender step then finding no posts, so the problem is the file matching, not the build. Let me find where posts are matched.'
    },
    toolBlock(0, 'toolu_01WbGrep', 'grep', {
      pattern: 'fast-glob|fg\\(',
      path: `${PROJECT}/scripts`,
      output_mode: 'content'
    }, t0 + 6_000, { output: grepOut }),
    toolBlock(0, 'toolu_01WbRead', 'read_file', { path: 'scripts/posts.mjs' }, t0 + 6_400, {
      output: numbered(POSTS_BEFORE),
      display: { kind: 'file', path: 'scripts/posts.mjs', language: 'js', preview: POSTS_BEFORE }
    }),
    {
      type: 'text',
      step: 1,
      text: 'Line 8 builds the glob with `path.join`, which uses backslashes on Windows. fast-glob treats a backslash as an escape character, so the pattern matches nothing there.'
    },
    toolBlock(1, 'toolu_01WbEdit', 'edit_file', {
      path: 'scripts/posts.mjs',
      old_string: "  const files = await fg(path.join(path.resolve(dir), '*.md'))",
      new_string: "  const files = await fg(fg.convertPathToPattern(path.resolve(dir)) + '/*.md')"
    }, t0 + 19_000, {
      output: 'Updated scripts/posts.mjs (1 replacement).',
      display: { kind: 'diff', path: 'scripts/posts.mjs', before: POSTS_BEFORE, after: POSTS_AFTER }
    }),
    toolBlock(2, 'toolu_01WbBuild', 'run_command', {
      command: 'npm run build',
      description: 'Rebuild to confirm posts are found',
      cwd: PROJECT
    }, t0 + 25_000, {
      endedAt: t0 + 30_100,
      output: `Exit code 0\n${BUILD_WIN_OK}`,
      display: { kind: 'command', command: 'npm run build', cwd: PROJECT, exitCode: 0, stdout: BUILD_WIN_OK, stderr: '' }
    }),
    {
      type: 'text',
      step: 3,
      text: md([
        'Fixed in `scripts/posts.mjs`, and the build now finishes on Windows with all 12 posts prerendered.',
        '',
        'On Windows `path.join` produced `C:\\Users\\you\\projects\\relay-site\\content\\posts\\*.md`. fast-glob only accepts forward slashes in patterns, so it read each backslash as an escape and matched nothing. On macOS the same call returns forward slashes, which is why it only broke on your laptop.',
        '',
        '`fg.convertPathToPattern()` turns the absolute folder into a valid pattern on every platform. It also escapes characters such as `(` and `[` in folder names, which would have caused the same problem in a different way.'
      ])
    }
  ]
  return {
    id: 'chat-winbuild',
    title: 'Build fails on Windows, works on Mac',
    createdAt: t0,
    updatedAt: t0 + 31_000,
    pinned: true,
    providerId: 'p-anthropic',
    modelId: 'claude-sonnet-5-5',
    permissionMode: 'auto-edit',
    folders: [PROJECT],
    attachments: [log],
    messages: [
      {
        id: 'm-wb-1',
        role: 'user',
        createdAt: t0,
        text: '`npm run build` works on my Mac but fails on my Windows laptop. Log attached.',
        attachmentIds: [log.id]
      },
      {
        id: 'm-wb-2',
        role: 'assistant',
        createdAt: t0 + 2_500,
        providerId: 'p-anthropic',
        model: 'claude-sonnet-5-5',
        blocks,
        status: 'done',
        usage: { inputTokens: 9_276, outputTokens: 744, cacheReadTokens: 6_120 }
      }
    ],
    alwaysAllow: [],
    todos: [],
    schemaVersion: 1
  }
}

/** Text content of the seeded text attachments (the mock has no disk to read from). */
export const ATTACHMENT_TEXT: Record<ID, string> = { 'att-build-log': BUILD_LOG }

export function seedChats(now: number): Chat[] {
  return [darkModeChat(now), rssChat(now), lazyImagesChat(now), windowsBuildChat(now)]
}

// Scratchpads

export interface SeedScratchFile extends ScratchFile {
  content: string
}

export function seedScratchpads(now: number): Record<ID, SeedScratchFile[]> {
  const file = (name: string, content: string, updatedAt: number, by: 'ai' | 'user'): SeedScratchFile => ({
    name,
    content,
    size: new TextEncoder().encode(content).length,
    updatedAt,
    by
  })
  const dm = todayAt(now, 18 * MIN, 2)
  const rss = todayAt(now, 52 * MIN, 1)
  return {
    'chat-darkmode': [
      file(
        'notes.md',
        md([
          '# Notes: dark mode flash',
          '',
          '- The theme class was set in a useEffect in ThemeToggle.tsx, so first paint is always light.',
          '- Storage key is `site-theme`. Kept it so returning visitors keep their choice.',
          '- index.html had no inline scripts and there is no CSP yet, so an inline script is fine.',
          '  A CSP added later needs a hash for it.',
          '- Build after the change: 148.22 kB JS, 1.84 s, no new warnings.',
          ''
        ]),
        dm - 30_000,
        'ai'
      ),
      file(
        'plan.md',
        md([
          '# Plan',
          '',
          '1. Read ThemeToggle.tsx and index.html.',
          '2. Inline script in <head>: read site-theme, fall back to prefers-color-scheme, set .dark on <html>.',
          '3. ThemeToggle: initial state from documentElement.classList, drop the mount effect.',
          '4. Add <meta name="color-scheme" content="light dark">.',
          '5. npm run build.',
          ''
        ]),
        dm - 75_000,
        'ai'
      ),
      file(
        'scratch/query.sql',
        md([
          '-- newsletter signups per day, last 30 days (data/site.db)',
          'select date(created_at) as day, count(*) as signups',
          'from signups',
          "where created_at >= date('now', '-30 day')",
          'group by day',
          'order by day;',
          ''
        ]),
        dm - 3 * HOUR,
        'user'
      )
    ],
    'chat-rss': [
      file(
        'plan.md',
        md([
          '# RSS feed',
          '',
          '- Reuse loadPosts() from scripts/posts.mjs (prerender already uses it).',
          '- Skip drafts, newest 20 posts.',
          '- Write dist/rss.xml after vite build; links use SITE_URL.',
          '- Then add <link rel="alternate" type="application/rss+xml"> to index.html.',
          ''
        ]),
        rss - 40_000,
        'ai'
      )
    ]
  }
}

// Text for simulated runs started from the composer

export function planDoc(request: string): string {
  return md([
    '# Next steps',
    '',
    `Request: ${request}`,
    '',
    '1. Reproduce the current behaviour with `npm run dev`.',
    '2. Make the change in as few files as possible.',
    '3. Run `npm run build` and check the output for new warnings.',
    '4. Write down anything left for later.',
    ''
  ])
}

export const LIVE_TODOS: TodoItem[] = [
  { content: 'Look at the project layout', status: 'completed', activeForm: 'Looking at the project layout' },
  { content: 'Write the plan to docs/next-steps.md', status: 'in_progress', activeForm: 'Writing the plan' },
  { content: 'Record findings in the scratchpad', status: 'pending', activeForm: 'Recording findings' }
]
