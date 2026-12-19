// Run with: node --test web/test/markdown.test.ts (Node strips the types; no test dependency in web/).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { LINK_ATTRS, parseMd } from '../src/magi/markdownParse.ts'

// Live run 2026-11-13 (seq 753–802): MELCHIOR's Notion table reached the console on one line.
test('a Markdown table becomes a table block', () => {
  const md = 'Ecco:\n\n| Titolo | Tipo |\n|---|:---:|\n| Budget mensile | page |\n| Attività | database |'
  assert.deepEqual(parseMd(md), [
    { t: 'p', lines: [[{ t: 'text', v: 'Ecco:' }]] },
    {
      t: 'table',
      head: [[{ t: 'text', v: 'Titolo' }], [{ t: 'text', v: 'Tipo' }]],
      rows: [
        [[{ t: 'text', v: 'Budget mensile' }], [{ t: 'text', v: 'page' }]],
        [[{ t: 'text', v: 'Attività' }], [{ t: 'text', v: 'database' }]],
      ],
    },
  ])
})

test('line breaks inside a paragraph are kept, blank lines split paragraphs', () => {
  assert.deepEqual(parseMd('one\ntwo\n\nthree'), [
    { t: 'p', lines: [[{ t: 'text', v: 'one' }], [{ t: 'text', v: 'two' }]] },
    { t: 'p', lines: [[{ t: 'text', v: 'three' }]] },
  ])
})

test('bold and inline code', () => {
  assert.deepEqual(parseMd('**(1) Jira** run `npm test` now'), [
    { t: 'p', lines: [[{ t: 'b', v: '(1) Jira' }, { t: 'text', v: ' run ' }, { t: 'code', v: 'npm test' }, { t: 'text', v: ' now' }]] },
  ])
})

test('bullet and numbered lists', () => {
  assert.deepEqual(parseMd('- SAM1-13: workouts\n- KAN-2: Task 2\n\n1. first\n2. second'), [
    { t: 'list', ordered: false, items: [[{ t: 'text', v: 'SAM1-13: workouts' }], [{ t: 'text', v: 'KAN-2: Task 2' }]] },
    { t: 'list', ordered: true, items: [[{ t: 'text', v: 'first' }], [{ t: 'text', v: 'second' }]] },
  ])
})

test('quotes, headings and fenced code', () => {
  assert.deepEqual(parseMd('## Title\n> quoted\n```\na  b\n```'), [
    { t: 'p', lines: [[{ t: 'b', v: 'Title' }]] },
    { t: 'quote', lines: [[{ t: 'text', v: 'quoted' }]] },
    { t: 'pre', v: 'a  b' },
  ])
})

test('a line with pipes but no separator row stays text', () => {
  assert.deepEqual(parseMd('a | b'), [{ t: 'p', lines: [[{ t: 'text', v: 'a | b' }]] }])
})

test('an unclosed ** stays literal', () => {
  assert.deepEqual(parseMd('2 ** 3'), [{ t: 'p', lines: [[{ t: 'text', v: '2 ** 3' }]] }])
})

// Tickets page (slice 3): tracker text has italic and links; Linear writes *x* and "* " bullets.
import { parseInline } from '../src/magi/markdownParse.ts'

test('_x_ and *x* are italic; underscores inside words are not', () => {
  assert.deepEqual(parseInline('an _a_ and *b* x'), [
    { t: 'text', v: 'an ' },
    { t: 'i', v: 'a' },
    { t: 'text', v: ' and ' },
    { t: 'i', v: 'b' },
    { t: 'text', v: ' x' },
  ])
  assert.deepEqual(parseInline('snake_case_name 2*3*4'), [{ t: 'text', v: 'snake_case_name 2*3*4' }])
})

test('bold still wins over italic', () => {
  assert.deepEqual(parseInline('**b** *i*'), [
    { t: 'b', v: 'b' },
    { t: 'text', v: ' ' },
    { t: 'i', v: 'i' },
  ])
})

test('an http(s) link becomes a link', () => {
  assert.deepEqual(parseInline('see [doc](https://a.b/c?d=1) now'), [
    { t: 'text', v: 'see ' },
    { t: 'a', v: 'doc', href: 'https://a.b/c?d=1' },
    { t: 'text', v: ' now' },
  ])
})

test('a link with another scheme stays text', () => {
  assert.deepEqual(parseInline('[x](javascript:alert(1))'), [{ t: 'text', v: '[x](javascript:alert(1))' }])
  assert.deepEqual(parseInline('[x](data:text/html,hi)'), [{ t: 'text', v: '[x](data:text/html,hi)' }])
})

test('a MAGI attachment proxy path is a link', () => {
  const href = '/api/tickets/linear/file?url=https%3A%2F%2Fuploads.linear.app%2Fa.png'
  assert.deepEqual(parseInline(`[f](${href})`), [{ t: 'a', v: 'f', href }])
  assert.deepEqual(parseInline('[f](/api/other)'), [{ t: 'text', v: '[f](/api/other)' }])
})

// Inline images (spec 2026-11-15): the browser loads only MAGI's proxy and local previews.
test('an image through the MAGI proxy, or a local blob preview, is an image', () => {
  const href = '/api/tickets/jira/file?url=https%3A%2F%2Fsite%2Frest%2Fapi%2F3%2Fattachment%2Fcontent%2F7'
  assert.deepEqual(parseInline(`![shot](${href})`), [{ t: 'img', v: 'shot', href }])
  assert.deepEqual(parseInline('![](blob:http://localhost:5173/0b1c)'), [{ t: 'img', v: 'image', href: 'blob:http://localhost:5173/0b1c' }])
})

test('an image from any other host is a link, never loaded', () => {
  assert.deepEqual(parseInline('![x](https://evil.example/a.png?s=1)'), [{ t: 'a', v: 'x', href: 'https://evil.example/a.png?s=1' }])
  assert.deepEqual(parseInline('![x](javascript:1)'), [{ t: 'text', v: '![x](javascript:1)' }])
  assert.deepEqual(parseInline('[x](blob:http://localhost:5173/0b1c)'), [{ t: 'text', v: '[x](blob:http://localhost:5173/0b1c)' }])
})

test('a link label keeps its words, not its markers', () => {
  assert.deepEqual(parseInline('[**bold link**](https://x.y)'), [{ t: 'a', v: 'bold link', href: 'https://x.y' }])
})

// Final review 2026-11-14 (I2): Jira text is written with backslash escapes so it reads back as the same text.
test('a backslash before a Markdown character shows that character as text', () => {
  assert.deepEqual(parseMd('C:\\\\temp\\\\\\_new \\*very\\* \\[x\\](https://a.b) a \\`b\\`'), [
    { t: 'p', lines: [[{ t: 'text', v: 'C:\\temp\\_new *very* [x](https://a.b) a `b`' }]] },
  ])
})

test('an escaped marker at line start is not a heading, list or quote', () => {
  assert.deepEqual(parseMd('\\# a\n1\\. b\n\\- c\n\\> d'), [
    { t: 'p', lines: [[{ t: 'text', v: '# a' }], [{ t: 'text', v: '1. b' }], [{ t: 'text', v: '- c' }], [{ t: 'text', v: '> d' }]] },
  ])
})

test('escapes inside bold and italic are shown without the backslash', () => {
  assert.deepEqual(parseInline('**a\\*b** _c\\_d_'), [{ t: 'b', v: 'a*b' }, { t: 'text', v: ' ' }, { t: 'i', v: 'c_d' }])
})

test('an escaped bracket inside a link label does not end the label', () => {
  assert.deepEqual(parseInline('[a\\]b](https://x.y)'), [{ t: 'a', v: 'a]b', href: 'https://x.y' }])
})

// Quick fix Q5 (user, 2026-12-04): URLs in answers and Magus output are clickable, in a new tab, http(s) only, never in code.
test('a bare http(s) URL becomes a link; trailing punctuation stays text', () => {
  assert.deepEqual(parseInline('open https://example.com/a?b=1, then http://x.y/z.'), [
    { t: 'text', v: 'open ' },
    { t: 'a', v: 'https://example.com/a?b=1', href: 'https://example.com/a?b=1' },
    { t: 'text', v: ', then ' },
    { t: 'a', v: 'http://x.y/z', href: 'http://x.y/z' },
    { t: 'text', v: '.' },
  ])
  assert.deepEqual(parseInline('(see https://a.b/c_(d))'), [
    { t: 'text', v: '(see ' },
    { t: 'a', v: 'https://a.b/c_(d)', href: 'https://a.b/c_(d)' },
    { t: 'text', v: ')' },
  ])
})

test('javascript:, data: and other schemes never become links', () => {
  for (const s of ['javascript:alert(1)', 'data:text/html,<b>x</b>', 'see javascript://https://a.b', 'ftp://a.b/c', 'blob:http://localhost/1'])
    assert.ok(parseInline(s).every((p) => p.t === 'text'), s)
})

test('a URL inside inline code or a code block stays plain text', () => {
  assert.deepEqual(parseInline('run `curl https://a.b/c`'), [
    { t: 'text', v: 'run ' },
    { t: 'code', v: 'curl https://a.b/c' },
  ])
  assert.deepEqual(parseMd('```\nnpm run dev # http://127.0.0.1:5173\n```'), [{ t: 'pre', v: 'npm run dev # http://127.0.0.1:5173' }])
})

test('every link opens in a new tab with noopener noreferrer', () => {
  assert.deepEqual(LINK_ATTRS, { target: '_blank', rel: 'noopener noreferrer' })
})

// W-15: a link inside bold or italic is a link too (the inner text is parsed for links only).
test('a URL or a link inside **bold** or _italic_ is linked', () => {
  assert.deepEqual(parseInline('**see https://example.com/a now**'), [
    { t: 'b', v: 'see https://example.com/a now', kids: [{ t: 'text', v: 'see ' }, { t: 'a', v: 'https://example.com/a', href: 'https://example.com/a' }, { t: 'text', v: ' now' }] },
  ])
  assert.deepEqual(parseInline('_[docs](https://example.com/d)_'), [
    { t: 'i', v: '[docs](https://example.com/d)', kids: [{ t: 'a', v: 'docs', href: 'https://example.com/d' }] },
  ])
  // No link inside: as before, no kids.
  assert.deepEqual(parseInline('**plain**'), [{ t: 'b', v: 'plain' }])
  // Only links: code and other markers inside stay text; an unsafe target stays text.
  assert.deepEqual(parseInline('**[x](javascript:alert(1))**'), [{ t: 'b', v: '[x](javascript:alert(1))' }])
})
