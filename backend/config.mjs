// Where things are. Everything can be overridden from the environment; nothing here is secret.
import { userInfo } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
export const ROOT = join(here, '..');                 // xasset-shorts/
export const PROJECT = join(ROOT, '..');
export const FRONTEND = join(ROOT, 'frontend');

// The owner's admin wallet (owner, 8 Dec, research/01 §24). A fresh fork's pool is created by the
// test Admin wallet, which names this one as the next admin at once; it accepts from its own wallet.
export const OWNER_ADMIN = process.env.XS_OWNER_ADMIN || 'BUz8Ea2wWAJ2V2hzV1e4cAmRqMCshtxyFbrRhRwHjXmj';

export const HOST = '127.0.0.1';                      // never listens on the network
export const PORT = Number(process.env.PORT || 4480);

// Postgres. The default is Postgres.app's own setup: the macOS user, no password, localhost only.
export const DB_NAME = process.env.XS_DB_NAME || 'xasset_shorts';
if (!/^[a-z][a-z0-9_]{0,40}$/.test(DB_NAME)) throw new Error('XS_DB_NAME must be lower-case letters, digits and _');
const pgBase = process.env.XS_PG || `postgres://${encodeURIComponent(userInfo().username)}@127.0.0.1:5432`;
export const DATABASE_URL = process.env.DATABASE_URL || `${pgBase}/${DB_NAME}`;
// Only used to create the database the first time. Skipped when DATABASE_URL is given.
export const DB_ADMIN_URL = process.env.DATABASE_URL ? null : `${pgBase}/postgres`;

// Jupiter's swap API, used only for a user's own swap in front of a deposit.
export const JUPITER_API = (process.env.JUPITER_API || 'https://lite-api.jup.ag/swap/v1').replace(/\/$/, '');
export const JUPITER_API_KEY = process.env.JUPITER_API_KEY || '';
