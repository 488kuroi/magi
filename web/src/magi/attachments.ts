// PROTOTYPE: local attachments. Files stay in the browser (object URLs); nothing is uploaded.

export type AttachmentKind = 'image' | 'video' | 'audio' | 'pdf' | 'text' | 'other'

export type Attachment = {
  id: string
  name: string
  size: number
  type: string
  kind: AttachmentKind
  url: string
  /** First lines of a text file, for the preview. */
  excerpt?: string
}

const TEXT_EXT = /\.(txt|md|markdown|json|csv|tsv|log|ya?ml|toml|xml|html?|css|s?js|jsx|tsx?|py|rb|go|rs|java|kt|swift|c|h|cpp|sh|sql|ini|env)$/i

export function kindOf(f: File): AttachmentKind {
  if (f.type.startsWith('image/')) return 'image'
  if (f.type.startsWith('video/')) return 'video'
  if (f.type.startsWith('audio/')) return 'audio'
  if (f.type === 'application/pdf') return 'pdf'
  if (f.type.startsWith('text/') || f.type === 'application/json' || TEXT_EXT.test(f.name)) return 'text'
  return 'other'
}

export async function toAttachment(f: File): Promise<Attachment> {
  const kind = kindOf(f)
  const excerpt = kind === 'text' ? (await f.slice(0, 1200).text()).split('\n').slice(0, 8).join('\n') : undefined
  return { id: crypto.randomUUID(), name: f.name, size: f.size, type: f.type, kind, url: URL.createObjectURL(f), excerpt }
}

export const fmtSize = (n: number) =>
  n < 1024 ? `${n} B` : n < 1024 ** 2 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1024 ** 2).toFixed(1)} MB`

export const extOf = (name: string) => (name.includes('.') ? name.split('.').pop()!.toUpperCase().slice(0, 4) : 'FILE')
