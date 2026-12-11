// @ts-nocheck  Not yet typed (research/01 §113): remove this line once the file passes the type check.
// Hylo on the fork: addresses, the oracle rewrite, and the swap instruction.
// Addresses and layouts come from Hylo's own IDL (reference/hylo-sdk, commit c16304e).
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { b58dec, b58enc, findPda, ata, TOKEN, getAccount, setAccountData, clock, mintSupply, ixFromIdl, u64le } from './lib.ts';

const here = dirname(fileURLToPath(import.meta.url));
export const hyloIdl = JSON.parse(readFileSync(join(here, '../../reference/hylo-sdk/hylo-idl/idls/hylo_exchange.json')));
export const HYLO = b58dec(hyloIdl.address);
export const HYLO_STATE = findPda(['hylo'], HYLO)[0];
export const HYUSD = findPda(['hyUSD'], HYLO)[0];
export const XSOL = findPda(['xSOL'], HYLO)[0];
const STABLE_AUTH = findPda(['mint_auth', HYUSD], HYLO)[0];
const LEVER_AUTH = findPda(['mint_auth', XSOL], HYLO)[0];
const FEE_AUTH = findPda(['fee_auth', HYUSD], HYLO)[0];
const FEE_VAULT = ata(FEE_AUTH, HYUSD);
const EVENT_AUTH = findPda(['__event_authority'], HYLO)[0];

// Hylo's Earn Pool (mainnet). sHYUSD is the token the docs call eHYUSD. Seeds are Hylo's IDL constants.
const EARN = b58dec('HysTabVUfmQBFcmzu1ctRd1Y1fxd66RBpboy1bmtDSQQ');
export const SHYUSD = findPda(['staked_hyUSD'], EARN)[0];
const EARN_POOL_CONFIG = findPda(['pool_config'], EARN)[0];
export const EARN_POOL_AUTH = findPda(['pool_auth'], EARN)[0];
const SHYUSD_AUTH = findPda(['mint_auth', SHYUSD], EARN)[0];
export const EARN_HYUSD_POOL = ata(EARN_POOL_AUTH, HYUSD);
const EARN_EVENT = findPda(['__event_authority'], EARN)[0];
const earnMetas = (user, withdraw) => {
  const keys = withdraw
    ? [user, EARN_POOL_CONFIG, HYLO_STATE, HYUSD, ata(user, HYUSD), FEE_AUTH, FEE_VAULT, ata(user, SHYUSD), EARN_POOL_AUTH, EARN_HYUSD_POOL, SHYUSD, TOKEN, EARN_EVENT, EARN]
    : [user, EARN_POOL_CONFIG, HYLO_STATE, HYUSD, ata(user, HYUSD), ata(user, SHYUSD), EARN_POOL_AUTH, EARN_HYUSD_POOL, SHYUSD_AUTH, SHYUSD, TOKEN, EARN_EVENT, EARN];
  const writable = withdraw ? [1, 1, 0, 0, 1, 0, 1, 1, 0, 1, 1, 0, 0, 0] : [1, 0, 0, 0, 1, 1, 0, 1, 0, 1, 0, 0, 0];
  return keys.map((pubkey, i) => ({ pubkey, isSigner: false, isWritable: !!writable[i] }));
};
// user is the pool's vault authority. It signs inside the program, not as a transaction signer.
export const earnDepositMetas = user => earnMetas(user, false);
export const earnWithdrawMetas = user => earnMetas(user, true);

// Byte offsets inside Hylo's state account, from its IDL (see research/08 §1).
const OFF = { interval: 206, leverFees: 250, solEpoch: 304, totalSol: 312, harvestEpoch: 321, threshold: 365, confTol: 383, oracle: 392, vusd: 433, paused: 478, lstPaused: 479 };

export function decodeHyloState(d) {
  const fee = o => Number(d.readBigUInt64LE(o)) / 1e4;
  return {
    oracle: new Uint8Array(d.subarray(OFF.oracle, OFF.oracle + 32)),
    intervalSecs: Number(d.readBigUInt64LE(OFF.interval)),
    totalSol: Number(d.readBigUInt64LE(OFF.totalSol)) / 1e9,
    solEpoch: d.readBigUInt64LE(OFF.solEpoch),
    harvestEpoch: d.readBigUInt64LE(OFF.harvestEpoch),
    threshold: Number(d.readBigUInt64LE(OFF.threshold)) / 1e9,
    vusd: Number(d.readBigUInt64LE(OFF.vusd)) / 1e6,
    paused: d[OFF.paused] !== 0 || d[OFF.lstPaused] !== 0,
    fees: { normal: [fee(250), fee(259)], sz1: [fee(268), fee(277)], sz2: [fee(286), fee(295)] },
  };
}

export async function readHylo() {
  const state = decodeHyloState((await getAccount(HYLO_STATE)).data);
  return { ...state, xsolSupply: Number(await mintSupply(XSOL)) / 1e6 };
}

// Pyth PriceUpdateV2 layout (verification level Full): price i64 @73, conf u64 @81,
// exponent i32 @89, publish_time i64 @93, prev_publish_time @101, ema @109/@117, posted_slot @125.
export function decodeOracle(d) {
  const exp = d.readInt32LE(89);
  return { price: Number(d.readBigInt64LE(73)) * 10 ** exp, conf: Number(d.readBigUInt64LE(81)) * 10 ** exp, exp, publishTime: d.readBigInt64LE(93), postedSlot: d.readBigUInt64LE(125), full: d[40] === 1 };
}
export async function readOracle(oracle) {
  return decodeOracle((await getAccount(oracle)).data);
}
// The fork's copy of the oracle account stops updating, and Hylo refuses prices older
// than 10 s, so the demo rewrites it: same account, same layout, new price and time.
// price === null keeps the current price and only refreshes the time. conf, in dollars, is
// Pyth's own confidence when the price is live from mainnet; otherwise confBps of the price.
export async function setSolPrice(oracle, price = null, confBps = 2, conf = null) {
  const d = Buffer.from((await getAccount(oracle)).data);
  const exp = d.readInt32LE(89);
  const raw = price === null ? d.readBigInt64LE(73) : BigInt(Math.round(price * 10 ** -exp));
  const rawConf = conf !== null && conf >= 0 && Number.isFinite(conf) ? BigInt(Math.round(conf * 10 ** -exp)) : (raw * BigInt(confBps)) / 10000n;
  const c = await clock();
  d.writeBigInt64LE(raw, 73);
  d.writeBigUInt64LE(rawConf, 81);
  d.writeBigInt64LE(c.unix, 93);
  d.writeBigInt64LE(c.unix - 1n, 101);
  d.writeBigInt64LE(raw, 109);
  d.writeBigUInt64LE(rawConf, 117);
  d.writeBigUInt64LE(c.slot, 125);
  await setAccountData(oracle, d);
  return Number(raw) * 10 ** exp;
}

// The 14 accounts of Hylo's hyUSD <-> xSOL swap, in Hylo's order, for a given user.
export function swapAccounts(user, oracle) {
  return {
    user, hylo: HYLO_STATE, sol_usd_pyth_feed: oracle, stablecoin_mint: HYUSD, stablecoin_auth: STABLE_AUTH,
    fee_auth: FEE_AUTH, fee_vault: FEE_VAULT, user_stablecoin_ta: ata(user, HYUSD), levercoin_mint: XSOL,
    levercoin_auth: LEVER_AUTH, user_levercoin_ta: ata(user, XSOL), token_program: TOKEN, event_authority: EVENT_AUTH, program: HYLO,
  };
}
// direction: 'stable_to_lever' (buy xSOL with hyUSD) or 'lever_to_stable' (sell xSOL for hyUSD)
export function swapIx(direction, user, oracle, amount) {
  return ixFromIdl(hyloIdl, HYLO, `convert_${direction}_lst`, swapAccounts(user, oracle), Buffer.concat([u64le(amount), Buffer.from([0])]));
}
export const hyloAddresses = () => ({ program: b58enc(HYLO), state: b58enc(HYLO_STATE), hyusd: b58enc(HYUSD), xsol: b58enc(XSOL) });
