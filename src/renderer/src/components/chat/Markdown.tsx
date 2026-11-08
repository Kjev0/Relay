// Markdown for assistant text, reasoning and file previews: GFM (tables, task lists, strikethrough),
// highlight.js classes from rehype-highlight (mapped to --syn-* in styles/highlight.css) and a code
// block with a language label, a wrap toggle and Copy. Raw HTML is never rendered, and links open in
// the system browser instead of navigating the app window.

import { memo, useState, type ComponentProps, type MouseEvent, type ReactNode } from 'react'
import ReactMarkdown, { type Components, type ExtraProps, type Options } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import rehypeHighlight from 'rehype-highlight'
import { Check, Copy, WrapText } from 'lucide-react'
import { api } from '../../lib/bridge'
import { IconButton, cx } from '../ui'
import { useCopy } from './useCopy'

const remarkPlugins: Options['remarkPlugins'] = [remarkGfm]
// detect: false so unlabeled blocks stay plain text instead of being guessed (often wrongly)
const rehypePlugins: Options['rehypePlugins'] = [[rehypeHighlight, { detect: false }]]

/** The parts of a hast node this file reads; avoids a direct dependency on @types/hast. */
interface HastNode {
  type: string
  value?: string
  tagName?: string
  properties?: Record<string, unknown>
  children?: HastNode[]
}

function textOf(node: HastNode | undefined): string {
  if (!node) return ''
  if (node.type === 'text') return node.value ?? ''
  return (node.children ?? []).map(textOf).join('')
}

function languageOf(node: HastNode | undefined): string | undefined {
  const classes = node?.properties?.className
  if (!Array.isArray(classes)) return undefined
  const lang = classes.map(String).find((c) => c.startsWith('language-'))
  return lang ? lang.slice('language-'.length) : undefined
}

export interface CodeBlockProps {
  language?: string
  /** Raw source, used by Copy. */
  text: string
  /** The rendered (highlighted) <code> element. */
  children: ReactNode
  className?: string
}

/** Fenced code on solid --code-bg with a slim header: language, wrap toggle, Copy. */
export function CodeBlock({ language, text, children, className }: CodeBlockProps) {
  const [wrap, setWrap] = useState(false)
  const [copied, copy] = useCopy()
  return (
    <div className={cx('md-code', className)}>
      <div className="md-code__head">
        <span className="md-code__lang">{language || 'text'}</span>
        <IconButton
          size="sm"
          icon={WrapText}
          label={wrap ? 'Stop wrapping lines' : 'Wrap long lines'}
          active={wrap}
          onClick={() => setWrap((w) => !w)}
        />
        <IconButton size="sm" icon={copied ? Check : Copy} label={copied ? 'Copied' : 'Copy code'} onClick={() => copy(text)} />
      </div>
      <pre className={cx('md-code__pre', wrap && 'is-wrapped')}>{children}</pre>
    </div>
  )
}

function Pre({ node, children }: ComponentProps<'pre'> & ExtraProps) {
  const code = (node as HastNode | undefined)?.children?.find((c) => c.type === 'element' && c.tagName === 'code')
  return (
    <CodeBlock language={languageOf(code)} text={textOf(code).replace(/\n$/, '')}>
      {children}
    </CodeBlock>
  )
}

const EXTERNAL = /^(https?:|mailto:)/i

function Link({ href, title, children }: ComponentProps<'a'> & ExtraProps) {
  const external = !!href && EXTERNAL.test(href)
  const open = (e: MouseEvent<HTMLAnchorElement>) => {
    // never let the app window navigate; only web and mail links leave the app
    e.preventDefault()
    if (external && href) void api.shell.openExternal(href)
  }
  return (
    <a href={href} title={title ?? (external ? href : undefined)} rel="noreferrer" onClick={open} onAuxClick={open}>
      {children}
    </a>
  )
}

const components: Components = { pre: Pre, a: Link }

export interface MarkdownProps {
  text: string
  className?: string
}

/** Renders markdown inside .prose. Memoized on the text, so finished blocks skip re-parsing while a reply streams. */
export const Markdown = memo(function Markdown({ text, className }: MarkdownProps) {
  return (
    <div className={cx('prose', className)}>
      <ReactMarkdown remarkPlugins={remarkPlugins} rehypePlugins={rehypePlugins} components={components}>
        {text}
      </ReactMarkdown>
    </div>
  )
})

/** Wraps source in a code fence that is longer than any backtick run inside it. */
export function fence(code: string, language = ''): string {
  let longest = 0
  for (const m of code.matchAll(/`+/g)) longest = Math.max(longest, m[0].length)
  const ticks = '`'.repeat(Math.max(3, longest + 1))
  const lang = /^[\w+#.-]+$/.test(language) ? language : ''
  return `${ticks}${lang}\n${code.replace(/\n$/, '')}\n${ticks}`
}
