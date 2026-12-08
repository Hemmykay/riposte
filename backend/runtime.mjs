// What the running backend knows about itself.
import { shortAddr } from './chain.mjs';

export const R = {
  mode: 'fork',        // the only mode built: a local surfpool fork of mainnet
  ready: false,
  step: 'Starting',
  error: null,
  fork: null,          // this fork's row in Postgres
  ownsFork: false,     // true when this process started surfpool itself
  labels: new Map(),   // address -> name, for the test wallets
  bots: new Map(),     // address -> name, for the backend's own bots: shown to the admin only
};
// What everyone sees: a test wallet's name, or the short address. A bot is just an address.
export const label = address => R.labels.get(address) ?? shortAddr(address);
// What the admin sees: bots by name too.
export const adminLabel = address => R.bots.get(address) ?? label(address);
