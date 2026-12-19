import { describe, expect, test } from 'vitest'
import { boundJql } from '../src/connectors/jira.js'
import { adfToText, blocksToText, textToAdf } from '../src/connectors/text.js'

const t = (text: string, marks?: unknown[]) => ({ type: 'text', text, ...(marks ? { marks } : {}) })

describe('Atlassian Document Format', () => {
  test('heading, paragraph with a link, bullet list and code become plain lines', () => {
    const doc = {
      type: 'doc',
      version: 1,
      content: [
        { type: 'heading', attrs: { level: 2 }, content: [t('Steps')] },
        { type: 'paragraph', content: [t('See '), t('the docs', [{ type: 'link', attrs: { href: 'https://x.example' } }]), t('.')] },
        { type: 'bulletList', content: [{ type: 'listItem', content: [{ type: 'paragraph', content: [t('one')] }] }, { type: 'listItem', content: [{ type: 'paragraph', content: [t('two')] }] }] },
        { type: 'codeBlock', content: [t('npm test')] },
      ],
    }
    expect(adfToText(doc)).toBe('## Steps\nSee the docs (https://x.example).\n- one\n- two\n```\nnpm test\n```')
  })

  test('null or empty description gives an empty string', () => {
    expect(adfToText(null)).toBe('')
  })

  test('plain text becomes one ADF paragraph per block of lines', () => {
    expect(textToAdf('a\n\nb')).toEqual({
      type: 'doc',
      version: 1,
      content: [
        { type: 'paragraph', content: [{ type: 'text', text: 'a' }] },
        { type: 'paragraph', content: [{ type: 'text', text: 'b' }] },
      ],
    })
  })
})

describe('Notion blocks', () => {
  const rt = (s: string) => [{ plain_text: s }]
  test('blocks render as plain lines carrying their block id', () => {
    const blocks = [
      { id: 'b1', type: 'heading_1', heading_1: { rich_text: rt('Budget') } },
      { id: 'b2', type: 'to_do', to_do: { rich_text: rt('pay rent'), checked: true } },
      { id: 'b3', type: 'to_do', to_do: { rich_text: rt('buy food'), checked: false } },
      { id: 'b4', type: 'bulleted_list_item', bulleted_list_item: { rich_text: rt('item') } },
      { id: 'b5', type: 'code', code: { rich_text: rt('x = 1') } },
      { id: 'b6', type: 'child_page', child_page: { title: 'Sub' } },
    ]
    expect(blocksToText(blocks)).toBe(
      ['# Budget [block b1]', '[x] pay rent [block b2]', '[ ] buy food [block b3]', '- item [block b4]', '```x = 1``` [block b5]', 'page: Sub [block b6]'].join('\n'),
    )
  })
})

describe('Jira JQL bounds', () => {
  test('a query with no project restriction is limited to the visible projects, ORDER BY kept outside', () => {
    expect(boundJql('status = Done ORDER BY created DESC', ['KAN', 'SAM1'])).toBe('project in (KAN, SAM1) AND (status = Done) ORDER BY created DESC')
  })
  test('a query that names a project is unchanged', () => {
    expect(boundJql('project = KAN AND status = Done', ['KAN', 'SAM1'])).toBe('project = KAN AND status = Done')
  })
  test('an empty query lists the visible projects', () => {
    expect(boundJql('', ['KAN'])).toBe('project in (KAN)')
  })
})
