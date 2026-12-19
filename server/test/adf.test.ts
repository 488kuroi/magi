import { describe, expect, test } from 'vitest'
import { adfToMarkdown, markdownToAdf } from '../src/connectors/adf.js'

const roundTrip = (md: string) => adfToMarkdown(markdownToAdf(md))

describe('ADF ↔ Markdown round trip', () => {
  test.each([
    ['paragraph', 'plain paragraph'],
    ['two paragraphs', 'one\n\ntwo'],
    ['headings 1 and 6', '# H1\n\n###### H6'],
    ['bold, italic, code, link', '**b** _i_ `c` [l](https://x)'],
    ['bold link', '[**bold link**](https://x.y/z)'],
    ['hard break', 'line one\nline two'],
    ['bullet list', '- a\n- b'],
    ['ordered list', '1. a\n2. b'],
    ['nested bullet list', '- a\n  - a1\n  - a2\n- b'],
    ['nested ordered list', '1. a\n   1. a1\n2. b'],
    ['code block with language', '```ts\nconst x = 1\n\nreturn x\n```'],
    ['code block without language', '```\nplain\n```'],
    ['table with header row', '| h1 | h2 |\n| --- | --- |\n| a | **b** |'],
    ['rule', 'a\n\n---\n\nb'],
    ['blockquote', '> quoted'],
    ['mixed document', '# Title\n\nIntro with **bold**.\n\n- one\n- two\n\n| k | v |\n| --- | --- |\n| x | y |\n\n```\ncode\n```'],
  ])('%s', (_name, md) => {
    expect(roundTrip(md)).toEqual({ md, lossy: [] })
  })

  test('bold becomes a strong mark', () => {
    expect(markdownToAdf('**b**')).toEqual({
      type: 'doc',
      version: 1,
      content: [{ type: 'paragraph', content: [{ type: 'text', text: 'b', marks: [{ type: 'strong' }] }] }],
    })
  })

  test('underscores and asterisks inside words stay text', () => {
    const doc = markdownToAdf('snake_case_name and 2*3*4')
    expect(doc.content).toEqual([{ type: 'paragraph', content: [{ type: 'text', text: 'snake_case_name and 2*3*4' }] }])
  })

  test('*x* is italic too, written back as _x_', () => {
    expect(roundTrip('*x*').md).toBe('_x_')
  })

  const para = (...lines: string[]) => ({
    type: 'paragraph',
    content: lines.flatMap((text, i) => [...(i ? [{ type: 'hardBreak' }] : []), { type: 'text', text }]),
  })
  test.each([
    ['backslashes before marks', 'C:\\temp\\_new'],
    ['asterisks', '*very*'],
    ['double asterisks', '**not bold**'],
    ['underscores', '_not italic_'],
    ['backticks', 'a `b` c'],
    ['a link written as text', '[x](https://a.b)'],
    ['a hash at line start', '# not heading'],
    ['a number and dot at line start', '1. not a list'],
    ['a number and paren at line start', '2) not a list'],
    ['a dash at line start', '- not a list'],
    ['a plus at line start', '+ not a list'],
    ['a quote mark at line start', '> not a quote'],
    ['a rule', '---'],
    ['a pipe at line start', '| not | a table |'],
    ['a fence', '```'],
  ])('plain Jira text stays the same text: %s', (_name, text) => {
    const doc = { type: 'doc', version: 1, content: [para(text)] }
    const r = adfToMarkdown(doc)
    expect(r.lossy).toEqual([])
    expect(markdownToAdf(r.md)).toEqual(doc)
  })

  test('a line after a hard break that looks like a block stays text', () => {
    const doc = { type: 'doc', version: 1, content: [para('a', '# b', '1. c')] }
    expect(markdownToAdf(adfToMarkdown(doc).md)).toEqual(doc)
  })

  test('a list item holding a list-looking text stays text', () => {
    const doc = { type: 'doc', version: 1, content: [{ type: 'bulletList', content: [{ type: 'listItem', content: [para('1. x')] }] }] }
    expect(markdownToAdf(adfToMarkdown(doc).md)).toEqual(doc)
  })

  test('marked text with marks characters inside stays the same', () => {
    const doc = { type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text: 'a*b_c]', marks: [{ type: 'strong' }] }] }] }
    expect(markdownToAdf(adfToMarkdown(doc).md)).toEqual(doc)
  })

  test('plain words with underscores inside are written without escapes', () => {
    expect(adfToMarkdown({ type: 'doc', version: 1, content: [para('snake_case_name and 2*3')] }).md).toBe('snake_case_name and 2*3')
  })

  test('a link with a non-http scheme stays text', () => {
    expect(markdownToAdf('[x](javascript:alert(1))').content[0]).toEqual({ type: 'paragraph', content: [{ type: 'text', text: '[x](javascript:alert(1))' }] })
  })
})

describe('ADF parts MAGI cannot convert back', () => {
  test('a panel and a mention are listed once each, in order, and the mention keeps its text', () => {
    const doc = {
      type: 'doc',
      version: 1,
      content: [
        { type: 'panel', attrs: { panelType: 'info' }, content: [{ type: 'paragraph', content: [{ type: 'text', text: 'note' }] }] },
        { type: 'paragraph', content: [{ type: 'text', text: 'hi ' }, { type: 'mention', attrs: { id: 'abc', text: '@Ada' } }] },
        { type: 'panel', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'again' }] }] },
      ],
    }
    const r = adfToMarkdown(doc)
    expect(r.lossy).toEqual(['panel', 'mention'])
    expect(r.md).toContain('note')
    expect(r.md).toContain('hi @Ada')
  })

  test('a picture or file shows as a placeholder with its name, and is listed', () => {
    const doc = {
      type: 'doc',
      version: 1,
      content: [
        { type: 'mediaSingle', content: [{ type: 'media', attrs: { id: 'm1', alt: 'shot.png' } }] },
        { type: 'mediaGroup', content: [{ type: 'media', attrs: { id: 'm2' } }] },
        { type: 'paragraph', content: [{ type: 'text', text: 'see ' }, { type: 'mediaInline', attrs: { id: 'm3', alt: 'log.txt' } }] },
      ],
    }
    const r = adfToMarkdown(doc)
    expect(r.md).toBe('[attachment: shot.png]\n\n[attachment]\n\nsee [attachment: log.txt]')
    expect(r.lossy).toEqual(['media'])
  })

  test('media, status, emoji, expand, date and inline card get human names', () => {
    const doc = {
      type: 'doc',
      version: 1,
      content: [
        { type: 'mediaSingle', content: [{ type: 'media', attrs: { id: 'm' } }] },
        {
          type: 'paragraph',
          content: [
            { type: 'status', attrs: { text: 'DONE' } },
            { type: 'emoji', attrs: { shortName: ':smile:', text: '😄' } },
            { type: 'date', attrs: { timestamp: '1700000000000' } },
            { type: 'inlineCard', attrs: { url: 'https://example.com/card' } },
          ],
        },
        { type: 'expand', attrs: { title: 'More' }, content: [{ type: 'paragraph', content: [{ type: 'text', text: 'hidden' }] }] },
      ],
    }
    const r = adfToMarkdown(doc)
    expect(r.lossy).toEqual(['media', 'status', 'emoji', 'date', 'inline card', 'expand'])
    expect(r.md).toContain('DONE')
    expect(r.md).toContain('😄')
    expect(r.md).toContain('https://example.com/card')
    expect(r.md).toContain('hidden')
  })

  test('an unknown node type is listed by its raw name and does not throw', () => {
    const r = adfToMarkdown({ type: 'doc', version: 1, content: [{ type: 'foo', content: [{ type: 'text', text: 'kept' }] }] })
    expect(r.lossy).toEqual(['foo'])
    expect(r.md).toContain('kept')
  })

  test('an unknown mark is listed too', () => {
    const r = adfToMarkdown({ type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text: 'red', marks: [{ type: 'textColor', attrs: { color: '#f00' } }] }] }] })
    expect(r).toEqual({ md: 'red', lossy: ['text color'] })
  })

  test('a null or broken mark is ignored, the text kept', () => {
    const doc = { type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text: 'hi', marks: [null, 7, { type: 'strong' }] }] }] }
    expect(adfToMarkdown(doc)).toEqual({ md: '**hi**', lossy: [] })
  })

  test('null, a string and garbage do not throw', () => {
    expect(adfToMarkdown(null)).toEqual({ md: '', lossy: [] })
    expect(adfToMarkdown('already text')).toEqual({ md: 'already text', lossy: [] })
    expect(adfToMarkdown({ type: 'doc', content: 'nope' }).md).toBe('')
  })
})

describe('inline images', () => {
  const single = (id: string, alt?: string, extra: Record<string, unknown> = {}) => ({
    type: 'mediaSingle',
    attrs: { layout: 'center' },
    content: [{ type: 'media', attrs: { type: 'file', id, collection: '', ...(alt === undefined ? {} : { alt }), ...extra } }],
  })
  const doc = (...content: unknown[]) => ({ type: 'doc', version: 1, content })

  test('a mapped mediaSingle reads as its own image block, not lossy', () => {
    const r = adfToMarkdown(doc({ type: 'paragraph', content: [{ type: 'text', text: 'see' }] }, single('m1', 'dot.png')), { mediaHref: (id) => (id === 'm1' ? 'https://x/a/1' : null) })
    expect(r).toEqual({ md: 'see\n\n![dot.png](https://x/a/1)', lossy: [] })
  })

  test('an image without alt reads as "image"; brackets in alt are escaped', () => {
    expect(adfToMarkdown(doc(single('m1')), { mediaHref: () => 'u' }).md).toBe('![image](u)')
    expect(adfToMarkdown(doc(single('m1', 'a]b')), { mediaHref: () => 'u' }).md).toBe('![a\\]b](u)')
  })

  test('an unmapped mediaSingle stays a placeholder and lossy', () => {
    expect(adfToMarkdown(doc(single('m1', 'dot.png')), { mediaHref: () => null })).toEqual({ md: '[attachment: dot.png]', lossy: ['media'] })
    expect(adfToMarkdown(doc(single('m1', 'dot.png')))).toEqual({ md: '[attachment: dot.png]', lossy: ['media'] })
  })

  test('a mapped image inside a list, table cell or quote stays a placeholder and lossy (saving could not keep it)', () => {
    const href = { mediaHref: () => 'https://x/a/1' }
    const list = doc({ type: 'bulletList', content: [{ type: 'listItem', content: [single('m1', 'a.png')] }] })
    const table = doc({ type: 'table', content: [{ type: 'tableRow', content: [{ type: 'tableHeader', content: [single('m1', 'a.png')] }] }] })
    const quote = doc({ type: 'blockquote', content: [single('m1', 'a.png')] })
    for (const d of [list, table, quote]) {
      const r = adfToMarkdown(d, href)
      expect(r.md).not.toContain('![')
      expect(r.md).toContain('[attachment: a.png]')
      expect(r.lossy).toContain('media')
    }
  })

  test('a standalone image paragraph with a known ref becomes a mediaSingle carrying the ref', () => {
    const d = markdownToAdf('text\n\n![a](https://x/a/10019)\n\nmore', { imageRef: () => '10019' })
    expect(d.content).toEqual([
      { type: 'paragraph', content: [{ type: 'text', text: 'text' }] },
      { type: 'mediaSingle', attrs: { layout: 'center' }, content: [{ type: 'media', attrs: { type: 'file', id: '', collection: '', alt: 'a', __ref: '10019' } }] },
      { type: 'paragraph', content: [{ type: 'text', text: 'more' }] },
    ])
  })

  test('an image inside a line, or with an unknown ref, is written as a link', () => {
    const link = (text: string, href: string) => ({ type: 'text', text, marks: [{ type: 'link', attrs: { href } }] })
    expect(markdownToAdf('see ![a](https://x/1) here', { imageRef: () => '1' }).content).toEqual([
      { type: 'paragraph', content: [{ type: 'text', text: 'see ' }, link('a', 'https://x/1'), { type: 'text', text: ' here' }] },
    ])
    expect(markdownToAdf('![a](https://x/1)', { imageRef: () => null }).content).toEqual([{ type: 'paragraph', content: [link('a', 'https://x/1')] }])
    expect(markdownToAdf('![a](https://x/1)').content).toEqual([{ type: 'paragraph', content: [link('a', 'https://x/1')] }])
  })

  test('round trip keeps the alt, escaped brackets included', () => {
    const md = '![a\\]b c](https://x/a/7)'
    const d = markdownToAdf(md, { imageRef: () => '7' })
    const media = (d.content[0]!.content![0]!.attrs as Record<string, unknown>)
    expect(media.alt).toBe('a]b c')
    media.id = 'm7'
    expect(adfToMarkdown(d, { mediaHref: () => 'https://x/a/7' }).md).toBe(md)
  })
})
