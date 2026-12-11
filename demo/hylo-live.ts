// @ts-nocheck  Not yet typed (research/01 §113): remove this line once the file passes the type check.
// Hylo's assets, read from mainnet over Helius and decoded here.
// The local fork is a separate copy: a price set on the fork is the price the program uses.
// This read never sends a transaction.
import { fetchExchange } from '../../simulations/read-hylo-chain.ts';
import { heliusRpc, heliusUrl, redact } from './helius.ts';
import { HYLO, decodeOracle } from './hylo.ts';
import { ata, b58enc, findPda, pk } from './lib.ts';

// Collateral mint -> the xAsset it backs. Addresses are Hylo's published mints.
const TICKER = {
  A7bdiYdS5GjqGFtxf17ppRHtDKPkkRqbKtR27dxvQXaS: 'xZEC',
  '98sMhvDwXj1RQi5c5Mndm3vPe9cBqPrbLaufMXFNMh5g': 'xHYPE',
  cbbtcf3aa214zXHbiAZQwf4122FBYbraNdFqgw4iMij: 'xBTC',
  '5Y8NV33Vv7WbnLfq3zBcKSdYPrk7g2KoiQoe7M2tcxp5': 'xONYC',
  '59obFNBzyTBGowrkif5uK7ojS58vsuWz3ZCvg6tfZAGw': 'xPST',
  '7vfCXTUXx5WJV5JADk17DUJ4ksgau7utNKj4b963voxs': 'xETH',
};

const leverMint = collateral => b58enc(findPda(['exo_levercoin', pk(collateral)], HYLO)[0]);
const vaultAta = collateral => b58enc(ata(findPda(['exo_vault_auth', pk(collateral)], HYLO)[0], pk(collateral)));

function bytesOf(entry) {
  if (!entry || !entry.data) return null;
  const raw = Array.isArray(entry.data) ? entry.data[0] : entry.data;
  return Buffer.from(raw, 'base64');
}
function mintOf(data) {
  if (!data || data.length < 45) return null;
  const decimals = data[44];
  return { supply: Number(data.readBigUInt64LE(36)) / 10 ** decimals, decimals };
}
function amountOf(data, decimals) {
  if (!data || data.length < 72) return 0;
  return Number(data.readBigUInt64LE(64)) / 10 ** decimals;
}
function priceOf(data) {
  try {
    if (!data || data.length < 133) return null;
    const o = decodeOracle(data);
    return o.price > 0 ? o : null;
  } catch {
    return null;
  }
}
function position(amount, price, conf, vusd, supply) {
  if (!(price > 0)) return { price: null, nav: null, cr: null, leverage: null };
  const tvl = amount * price;
  return {
    price,
    nav: supply > 0 ? (tvl - vusd) / supply : null,
    cr: vusd > 0 ? (amount * (price - conf)) / vusd : null,
    leverage: tvl > vusd ? tvl / (tvl - vusd) : null,
  };
}

let cache = { at: 0, value: null };

export async function readHyloAssets() {
  if (cache.value && Date.now() - cache.at < 20_000) return cache.value;
  if (!heliusUrl()) return { ok: false, message: 'No mainnet RPC is set.' };
  try {
    const book = await fetchExchange();
    const exo = book.exoPairs;
    const keys = [book.hylo.sol_usd_oracle, book.hylo.stablecoin_mint, book.hylo.levercoin_mint];
    for (const p of exo) keys.push(p.oracle, leverMint(p.collateral_mint), p.collateral_mint, vaultAta(p.collateral_mint));
    const got = await heliusRpc('getMultipleAccounts', [keys, { encoding: 'base64' }]);
    const rows = got.value.map(bytesOf);
    const sol = priceOf(rows[0]);
    const hyusd = mintOf(rows[1]);
    const xsol = mintOf(rows[2]);
    const solPos = sol ? position(book.hylo.total_sol_cache.total_sol, sol.price, sol.conf, book.hylo.virtual_stablecoin.supply, xsol?.supply ?? 0) : position(0, null, 0, 0, 0);
    const assets = [
      { symbol: 'hyUSD', mint: book.hylo.stablecoin_mint, supply: hyusd?.supply ?? null },
      {
        symbol: 'xSOL', mint: book.hylo.levercoin_mint, supply: xsol?.supply ?? null,
        collateral: book.hylo.total_sol_cache.total_sol, virtualUsd: book.hylo.virtual_stablecoin.supply,
        ...solPos, paused: book.hylo.protocol_paused || book.hylo.lst_pair_paused,
      },
    ];
    exo.forEach((p, i) => {
      const base = 3 + i * 4;
      const mark = priceOf(rows[base]);
      const lever = mintOf(rows[base + 1]);
      const collateral = mintOf(rows[base + 2]);
      const held = collateral ? amountOf(rows[base + 3], collateral.decimals) : 0;
      const pos = mark ? position(held, mark.price, mark.conf, p.virtual_stablecoin.supply, lever?.supply ?? 0) : position(0, null, 0, 0, 0);
      assets.push({
        symbol: TICKER[p.collateral_mint] || 'xAsset',
        mint: leverMint(p.collateral_mint),
        collateralMint: p.collateral_mint,
        supply: lever?.supply ?? null,
        collateral: held,
        virtualUsd: p.virtual_stablecoin.supply,
        ...pos,
        paused: p.paused,
        cap: p.levercoin_market_cap_limit,
        borrowFloor: p.borrow_rate_curve_config?.floor_rate ?? null,
        borrowCeil: p.borrow_rate_curve_config?.ceil_rate ?? null,
      });
    });
    const value = { ok: true, source: 'helius', readAt: book.readAt, epoch: book.epoch, assets };
    cache = { at: Date.now(), value };
    return value;
  } catch (e) {
    return { ok: false, message: redact(e.message || e) };
  }
}
