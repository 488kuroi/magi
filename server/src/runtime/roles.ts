import type { MagusId } from '../agents/types.js'

/** The role texts live in config/defaults.ts (DEFAULT_ROLES); the saved ones in the config store. */
export const IDS: MagusId[] = ['melchior', 'balthasar', 'casper']
export const RANK: Record<MagusId, string> = { melchior: 'Engineering', balthasar: 'Product & Economics', casper: 'Requirements & QA' }
