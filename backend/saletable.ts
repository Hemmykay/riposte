// @ts-nocheck  Not yet typed (research/01 §113): remove this line once the file passes the type check.
// The sale's own address lookup table (research/09 §28). A sale paid out in another token carries
// the sale and Jupiter's swap in one transaction, and the sale's fixed accounts (the book, the pool,
// the vault, Hylo's Earn Pool accounts, the mints) take most of its 1,232 bytes as 32-byte keys.
// Read from this table each costs one byte. The table holds only accounts every holder shares:
// never a holder's wallet, token account or stake. The keeper's throwaway key (demo/.keys) creates
// and extends it, once per fork; a new account is added the first time a sale needs it.
import { join } from 'node:path';
import * as L from '../demo/lib.ts';
import * as C from './chain.ts';
import { readLookupTable } from './solana.ts';
import { ROOT } from './config.ts';

const ALT = L.b58dec('AddressLookupTab1e1111111111111111111111111');
const AUTH = L.loadOrCreateKeypair(join(ROOT, 'demo/.keys/keeper.json'));
let table = null;          // { key, addresses } of this fork's table
let busy = Promise.resolve();

const send = ixs => C.serial(async () => { await C.hooks.beforeSend(); return L.sendIxs(AUTH, ixs, { units: 200_000 }); });

async function create() {
  const slot = await L.rpc('getSlot', [{ commitment: 'finalized' }]).catch(() => L.rpc('getSlot', []));
  const [key, bump] = L.findPda([AUTH.pub, L.u64le(slot)], ALT);
  const r = await send([{ programId: ALT, keys: [
    { pubkey: key, isSigner: false, isWritable: true },
    { pubkey: AUTH.pub, isSigner: true, isWritable: false },
    { pubkey: AUTH.pub, isSigner: true, isWritable: true },
    { pubkey: L.SYSTEM, isSigner: false, isWritable: false },
  ], data: Buffer.concat([L.u32le(0), L.u64le(slot), Buffer.from([bump])]) }]);
  if (!r.ok) throw new Error(`could not create the sale's lookup table: ${JSON.stringify(r.err)}`);
  return { key, addresses: [] };
}

async function extend(t, add) {
  for (let i = 0; i < add.length; i += 20) {
    const part = add.slice(i, i + 20);
    const r = await send([{ programId: ALT, keys: [
      { pubkey: t.key, isSigner: false, isWritable: true },
      { pubkey: AUTH.pub, isSigner: true, isWritable: false },
      { pubkey: AUTH.pub, isSigner: true, isWritable: true },
      { pubkey: L.SYSTEM, isSigner: false, isWritable: false },
    ], data: Buffer.concat([L.u32le(2), L.u64le(part.length), ...part.map(a => Buffer.from(L.pk(a)))]) }]);
    if (!r.ok) throw new Error(`could not extend the sale's lookup table: ${JSON.stringify(r.err)}`);
  }
  // A table's new addresses can be read from the slot after the one that added them.
  const at = await L.rpc('getSlot', [{ commitment: 'processed' }]);
  for (let i = 0; i < 40; i++) { await L.sleep(150); if (await L.rpc('getSlot', [{ commitment: 'processed' }]) > at + 1) break; }
  const read = await readLookupTable(t.key);
  return read || t;
}

// The table for these instructions, holding every account they use that no holder owns.
// `personal` lists the accounts that belong to the holder and stay out of it.
export function saleTable(instructions, personal) {
  const job = busy.then(async () => {
    const own = new Set(personal.map(L.addr));
    const want = [];
    for (const ix of instructions) for (const k of ix.keys) {
      const a = L.addr(k.pubkey);
      if (k.isSigner || own.has(a) || want.includes(a)) continue;
      want.push(a);
    }
    if (table) table = (await readLookupTable(table.key)) || null;   // gone after a fork restart
    if (!table) table = await create();
    const add = want.filter(a => !table.addresses.includes(a));
    if (add.length && table.addresses.length + add.length > 256) throw new Error("the sale's lookup table is full");
    if (add.length) table = await extend(table, add);
    return table;
  });
  busy = job.catch(() => {});
  return job;
}
