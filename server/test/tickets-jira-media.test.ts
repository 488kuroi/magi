import { describe, expect, test } from 'vitest'
import { adfToMarkdown, markdownToAdf, type AdfDoc } from '../src/connectors/adf.js'
import { hrefByMedia, mediaIdFromLocation, resolveMedia } from '../src/tickets/jiraMedia.js'

const UUID = '9c34b713-ff42-4fdc-8e92-ac075d2c6b0a'
const href = (ref: string) => `https://site/rest/api/3/attachment/content/${ref}`

describe('mediaIdFromLocation', () => {
  test('the uuid in /file/<uuid>/', () => {
    expect(mediaIdFromLocation(`https://api.media.atlassian.com/file/${UUID}/binary?token=x&client=y`)).toBe(UUID)
  })
  test('null for a missing or different location', () => {
    expect(mediaIdFromLocation(null)).toBeNull()
    expect(mediaIdFromLocation('https://api.media.atlassian.com/other/abc/')).toBeNull()
  })
})

describe('resolveMedia', () => {
  const written = (md: string) => markdownToAdf(md, { imageRef: (h) => /content\/(\d+)$/.exec(h)?.[1] ?? null })

  test('fills the media id and the pixel size, and strips __ref', async () => {
    const r = await resolveMedia(written(`![a.png](${href('10')})`), async () => ({ id: UUID, width: 40, height: 20 }), href)
    expect(r.linked).toEqual([])
    expect(r.doc.content[0]).toEqual({
      type: 'mediaSingle',
      attrs: { layout: 'center' },
      content: [{ type: 'media', attrs: { type: 'file', id: UUID, collection: '', alt: 'a.png', width: 40, height: 20 } }],
    })
  })

  test('reuses previous attrs by media id', async () => {
    const previous: AdfDoc = {
      type: 'doc',
      version: 1,
      content: [
        { type: 'mediaSingle', attrs: { layout: 'wide', width: 640, widthType: 'pixel' }, content: [{ type: 'media', attrs: { type: 'file', id: UUID, collection: '', width: 1280, height: 720 } }] },
      ],
    }
    const r = await resolveMedia(written(`text\n\n![a.png](${href('10')})`), async () => ({ id: UUID, width: 40, height: 20 }), href, previous)
    expect(r.doc.content[1]).toEqual({
      type: 'mediaSingle',
      attrs: { layout: 'wide', width: 640, widthType: 'pixel' },
      content: [{ type: 'media', attrs: { type: 'file', id: UUID, collection: '', alt: 'a.png', width: 1280, height: 720 } }],
    })
  })

  test("keeps every attr Jira's own editor put on a previous media node (collection, localId…)", async () => {
    const prevMedia = { type: 'file', id: UUID, collection: 'contentId-10001', localId: 'loc-1', alt: 'shot.png', width: 1280, height: 720 }
    const previous: AdfDoc = { type: 'doc', version: 1, content: [{ type: 'mediaSingle', attrs: { layout: 'center' }, content: [{ type: 'media', attrs: prevMedia }] }] }
    const r = await resolveMedia(written(`![shot.png](${href('10')})`), async () => ({ id: UUID, width: 40, height: 20 }), href, previous)
    expect(r.doc.content[0]!.content![0]!.attrs).toEqual(prevMedia)
  })

  test('unresolvable image falls back to a link', async () => {
    const r = await resolveMedia(written(`![a.png](${href('10')})\n\n![b.png](${href('11')})`), async (ref) => (ref === '11' ? { id: UUID, width: null, height: null } : null), href)
    expect(r.linked).toEqual(['a.png'])
    expect(r.doc.content[0]).toEqual({ type: 'paragraph', content: [{ type: 'text', text: 'a.png', marks: [{ type: 'link', attrs: { href: href('10') } }] }] })
    expect(r.doc.content[1]!.content![0]!.attrs).toEqual({ type: 'file', id: UUID, collection: '', alt: 'b.png' })
    expect(JSON.stringify(r.doc)).not.toContain('__ref')
  })

  test('a lookup that throws counts as unresolvable', async () => {
    const r = await resolveMedia(written(`![a.png](${href('10')})`), async () => {
      throw new Error('boom')
    }, href)
    expect(r.linked).toEqual(['a.png'])
  })
})

describe('hrefByMedia', () => {
  test('maps by media id, not by order; the first attachment wins for a shared media id', () => {
    const lookup = hrefByMedia(
      [
        { id: '1', mediaId: 'm-b' },
        { id: '2', mediaId: 'm-a' },
        { id: '3', mediaId: 'm-a' },
        { id: '4', mediaId: null },
      ],
      href,
    )
    const doc = {
      type: 'doc',
      version: 1,
      content: ['m-a', 'm-b', 'm-gone'].map((id) => ({ type: 'mediaSingle', attrs: { layout: 'center' }, content: [{ type: 'media', attrs: { type: 'file', id, collection: '', alt: id } }] })),
    }
    expect(adfToMarkdown(doc, { mediaHref: lookup })).toEqual({
      md: `![m-a](${href('2')})\n\n![m-b](${href('1')})\n\n[attachment: m-gone]`,
      lossy: ['media'],
    })
  })
})
