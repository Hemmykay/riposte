//! Hylo as this program sees it: the xAsset's NAV and leverage, which way Hylo's
//! hyUSD <-> xAsset swap is open, what it costs, and the call into it.
//!
//! Everything is read from Hylo's own state account and the price account Hylo
//! itself uses, with the same checks and the same rounding as Hylo's code
//! (hylo-core: exchange_context, exchange_math, pyth/oracle; SDK commit c16304e).
//! Byte offsets come from Hylo's IDL and are listed in research/08.

use anchor_lang::prelude::*;
use anchor_lang::solana_program::{
    instruction::{AccountMeta, Instruction},
    program::invoke_signed,
};

use crate::constants::*;
use crate::error::ShortsError;

const HYLO_STATE_DISCRIMINATOR: [u8; 8] = [114, 161, 169, 210, 204, 175, 149, 174];
const HYLO_STATE_LEN: usize = 511;
const OFF_STABLE_MINT: usize = 104;
const OFF_LEVER_MINT: usize = 136;
const OFF_ORACLE_INTERVAL: usize = 206;
/// LevercoinFees: (mint, redeem) for normal, sell zone 1, sell zone 2; 9 bytes each.
const OFF_LEVER_FEES: usize = 250;
const OFF_TOTAL_SOL_EPOCH: usize = 304;
const OFF_TOTAL_SOL: usize = 312;
/// `yield_harvest_cache.epoch`: the epoch of Hylo's last `harvest_yield` (TotalSolCache is 17 bytes).
const OFF_YIELD_HARVEST_EPOCH: usize = 321;
const OFF_MINT_THRESHOLD: usize = 365;
const OFF_CONF_TOLERANCE: usize = 383;
const OFF_ORACLE: usize = 392;
const OFF_VIRTUAL_STABLE: usize = 433;
const OFF_PROTOCOL_PAUSED: usize = 478;
const OFF_LST_PAIR_PAUSED: usize = 479;

/// Pyth `PriceUpdateV2` with verification level Full.
const PRICE_UPDATE_DISCRIMINATOR: [u8; 8] = [34, 241, 35, 99, 157, 126, 244, 205];
const OFF_PYTH_VERIFICATION: usize = 40;
const OFF_PYTH_PRICE: usize = 73;
const OFF_PYTH_CONF: usize = 81;
const OFF_PYTH_EXPONENT: usize = 89;
const OFF_PYTH_PUBLISH_TIME: usize = 93;
const OFF_PYTH_POSTED_SLOT: usize = 125;

/// `convert_stable_to_lever_lst` and `convert_lever_to_stable_lst`.
const IX_STABLE_TO_LEVER: [u8; 8] = [70, 153, 236, 141, 152, 102, 238, 157];
const IX_LEVER_TO_STABLE: [u8; 8] = [203, 251, 143, 181, 230, 117, 64, 207];
/// Both take the same 14 accounts: user, hylo, sol_usd_pyth_feed, stablecoin_mint,
/// stablecoin_auth, fee_auth, fee_vault, user_stablecoin_ta, levercoin_mint,
/// levercoin_auth, user_levercoin_ta, token_program, event_authority, program.
pub const SWAP_ACCOUNTS: usize = 14;
const SWAP_WRITABLE: [bool; SWAP_ACCOUNTS] = [
    true, true, false, true, false, false, true, true, true, false, true, false, false, false,
];
pub const SWAP_USER: usize = 0;
pub const SWAP_HYLO: usize = 1;
pub const SWAP_ORACLE: usize = 2;
pub const SWAP_STABLE_MINT: usize = 3;
pub const SWAP_USER_STABLE: usize = 7;
pub const SWAP_LEVER_MINT: usize = 8;
pub const SWAP_USER_LEVER: usize = 10;
pub const SWAP_PROGRAM: usize = 13;

/// Hylo's collateral-ratio zones (rebalance/mode.rs).
#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum Zone {
    Depeg,
    SellZone2,
    SellZone1,
    Neutral,
    BuyZone1,
    BuyZone2,
}

impl Zone {
    fn from_cr(cr_e9: u128) -> Zone {
        match cr_e9 {
            c if c < 1_000_000_000 => Zone::Depeg,
            c if c < 1_200_000_000 => Zone::SellZone2,
            c if c < 1_350_000_000 => Zone::SellZone1,
            c if c < 1_650_000_000 => Zone::Neutral,
            c if c < 1_750_000_000 => Zone::BuyZone1,
            _ => Zone::BuyZone2,
        }
    }
}

pub struct HyloView {
    /// SOL/USD spot.
    pub price_e9: u128,
    /// Hylo's collateral ratio at the lower price bound, as Hylo computes it.
    pub cr_e9: u128,
    pub zone: Zone,
    /// The xAsset's leverage on SOL.
    pub lev_e4: u128,
    /// The xAsset's NAV at the lower price bound: what Hylo pays, before its fee.
    pub nav_lo: u128,
    /// NAV at spot: what the routes are priced from.
    pub nav_mid: u128,
    /// NAV at the upper price bound: what Hylo charges, before its fee.
    pub nav_hi: u128,
    /// hyUSD -> xAsset is open (Hylo's `stable_to_lever_conversion_enabled`).
    pub can_buy: bool,
    /// xAsset -> hyUSD is open (Hylo's `lever_to_stable_conversion_enabled`).
    pub can_sell: bool,
    /// Hylo's fee on hyUSD -> xAsset in the current zone.
    pub buy_fee_e4: u128,
    /// Hylo's fee on xAsset -> hyUSD.
    pub sell_fee_e4: u128,
    /// hyUSD Hylo will still pay out for xAsset before its own CR reaches 135%.
    pub max_sell_stable: u128,
}

impl HyloView {
    /// What one xAsset costs when bought from Hylo, fee included.
    pub fn buy_price(&self) -> u128 {
        ceil_div(self.nav_hi * E4, E4 - self.buy_fee_e4)
    }

    /// What Hylo pays for one xAsset, fee taken off.
    pub fn sell_price(&self) -> u128 {
        self.nav_lo * (E4 - self.sell_fee_e4) / E4
    }

    /// hyUSD to send Hylo to receive at least `x` xAsset. Hylo takes its fee off
    /// the hyUSD (rounded up), then divides by the upper NAV (rounded down).
    pub fn stable_in_for(&self, x: u128) -> u128 {
        let after_fee = ceil_div(x * self.nav_hi, E9);
        ceil_div(after_fee * E4, E4 - self.buy_fee_e4) + 1
    }
}

pub fn ceil_div(a: u128, b: u128) -> u128 {
    (a + b - 1) / b
}

fn rd_u64(d: &[u8], o: usize) -> u64 {
    let mut b = [0u8; 8];
    b.copy_from_slice(&d[o..o + 8]);
    u64::from_le_bytes(b)
}

fn rd_key(d: &[u8], o: usize) -> Pubkey {
    let mut b = [0u8; 32];
    b.copy_from_slice(&d[o..o + 32]);
    Pubkey::new_from_array(b)
}

/// Hylo's `UFixValue64 { bits: u64, exp: i8 }`, rescaled to `decimals`.
fn rd_fix(d: &[u8], o: usize, decimals: i32) -> Result<u128> {
    let bits = rd_u64(d, o) as u128;
    let shift = decimals + (d[o + 8] as i8) as i32;
    require!((-18..=18).contains(&shift), ShortsError::Math);
    Ok(if shift >= 0 {
        bits * 10u128.pow(shift as u32)
    } else {
        bits / 10u128.pow((-shift) as u32)
    })
}

/// Hylo's state account: owned by Hylo's program, right type, full length.
fn check_hylo_state(hylo: &AccountInfo) -> Result<()> {
    require_keys_eq!(*hylo.owner, HYLO_PROGRAM_ID, ShortsError::BadHyloAccount);
    let d = hylo.try_borrow_data()?;
    require!(
        d.len() >= HYLO_STATE_LEN && d[..8] == HYLO_STATE_DISCRIMINATOR,
        ShortsError::BadHyloAccount
    );
    Ok(())
}

/// The epoch in which Hylo last ran `harvest_yield` (paid its LST yield into the Earn Pool).
pub fn yield_harvest_epoch(hylo: &AccountInfo) -> Result<u64> {
    check_hylo_state(hylo)?;
    let d = hylo.try_borrow_data()?;
    Ok(rd_u64(&d, OFF_YIELD_HARVEST_EPOCH))
}

/// Hylo's stablecoin mint, levercoin mint and price account, for pool creation.
pub fn hylo_config(hylo: &AccountInfo) -> Result<(Pubkey, Pubkey, Pubkey)> {
    check_hylo_state(hylo)?;
    let d = hylo.try_borrow_data()?;
    Ok((rd_key(&d, OFF_STABLE_MINT), rd_key(&d, OFF_LEVER_MINT), rd_key(&d, OFF_ORACLE)))
}

pub fn load(
    hylo: &AccountInfo,
    oracle: &AccountInfo,
    xasset_supply: u64,
    clock: &Clock,
) -> Result<HyloView> {
    check_hylo_state(hylo)?;
    let d = hylo.try_borrow_data()?;
    require!(
        d[OFF_PROTOCOL_PAUSED] == 0 && d[OFF_LST_PAIR_PAUSED] == 0,
        ShortsError::HyloNotReady
    );
    // Hylo values its LSTs once per epoch; a cache from an earlier epoch is rejected by Hylo too.
    require!(rd_u64(&d, OFF_TOTAL_SOL_EPOCH) == clock.epoch, ShortsError::HyloNotReady);
    let total_sol = rd_fix(&d, OFF_TOTAL_SOL, 9)?;
    let stable_e9 = rd_fix(&d, OFF_VIRTUAL_STABLE, 9)?;
    let threshold_e9 = rd_fix(&d, OFF_MINT_THRESHOLD, 9)?;
    let conf_tolerance_e9 = rd_fix(&d, OFF_CONF_TOLERANCE, 9)?;
    let interval = rd_u64(&d, OFF_ORACLE_INTERVAL);
    let fee = |i: usize| rd_fix(&d, OFF_LEVER_FEES + 9 * i, 4);
    let (fee_mint, fee_redeem) = (fee(0)?, fee(1)?);
    let (fee_mint_sz1, fee_mint_sz2) = (fee(2)?, fee(4)?);

    // The price: the account Hylo reads, checked the way Hylo checks it.
    require_keys_eq!(oracle.key(), rd_key(&d, OFF_ORACLE), ShortsError::BadOracle);
    require_keys_eq!(*oracle.owner, PYTH_RECEIVER_ID, ShortsError::BadOracle);
    let o = oracle.try_borrow_data()?;
    require!(
        o.len() >= OFF_PYTH_POSTED_SLOT + 8
            && o[..8] == PRICE_UPDATE_DISCRIMINATOR
            && o[OFF_PYTH_VERIFICATION] == 1,
        ShortsError::OracleRejected
    );
    let price = rd_u64(&o, OFF_PYTH_PRICE) as i64;
    let conf = rd_u64(&o, OFF_PYTH_CONF) as u128;
    let exponent = rd_u64(&o, OFF_PYTH_EXPONENT) as u32 as i32;
    let publish_time = rd_u64(&o, OFF_PYTH_PUBLISH_TIME) as i64;
    let posted_slot = rd_u64(&o, OFF_PYTH_POSTED_SLOT);
    require!(price > 0 && (-9..=-2).contains(&exponent), ShortsError::OracleRejected);
    require!(
        publish_time > 0
            && clock.unix_timestamp > 0
            && (publish_time as u64).saturating_add(interval) >= clock.unix_timestamp as u64,
        ShortsError::OracleRejected
    );
    // Hylo counts 200 ms slots: `interval * 5` slots.
    require!(
        clock.slot >= posted_slot && clock.slot - posted_slot <= interval.saturating_mul(5),
        ShortsError::OracleRejected
    );
    let scale = 10u128.pow((9 + exponent) as u32);
    let spot = price as u128 * scale;
    let conf = conf * scale;
    require!(conf < spot && conf * E9 / spot <= conf_tolerance_e9, ShortsError::OracleRejected);
    let (lower, upper) = (spot - conf, spot + conf);

    // Collateral value and collateral ratio (CR uses the lower bound).
    let tvl_lo = total_sol * lower / E9;
    let tvl_mid = total_sol * spot / E9;
    let tvl_hi = ceil_div(total_sol * upper, E9);
    let cr_e9 = if stable_e9 == 0 { u128::MAX } else { total_sol * lower / stable_e9 };
    let zone = Zone::from_cr(cr_e9);
    require!(zone != Zone::Depeg && xasset_supply > 0 && tvl_lo > stable_e9, ShortsError::HyloDepegged);

    // NAV in dollars per token at 9 decimals, rounded as Hylo rounds it.
    let supply = xasset_supply as u128;
    let nav_lo = (tvl_lo - stable_e9) * 1_000_000 / supply;
    let nav_mid = (tvl_mid - stable_e9) * 1_000_000 / supply;
    let nav_hi = ceil_div((tvl_hi - stable_e9) * 1_000_000, supply);
    require!(nav_lo > 0, ShortsError::HyloDepegged);

    let can_sell = cr_e9 >= threshold_e9;
    let can_buy = !can_sell;
    let buy_fee_e4 = match zone {
        Zone::SellZone1 => fee_mint_sz1,
        Zone::SellZone2 => fee_mint_sz2,
        _ => fee_mint,
    };
    // xAsset -> hyUSD is capped so Hylo's CR stays at 135% or more, so the fee is always the normal one.
    let max_sell_stable = (tvl_lo * 100 / 135).saturating_sub(stable_e9) / 1_000;
    require!(buy_fee_e4 < E4 && fee_redeem < E4, ShortsError::Math);

    Ok(HyloView {
        price_e9: spot,
        cr_e9,
        zone,
        lev_e4: (tvl_mid * E4 / (tvl_mid - stable_e9)).min(100_000_000),
        nav_lo,
        nav_mid,
        nav_hi,
        can_buy,
        can_sell,
        buy_fee_e4,
        sell_fee_e4: fee_redeem,
        max_sell_stable,
    })
}

/// USDC/USD from Pyth's sponsored account, 9 decimals: (spot, spot - conf, spot + conf).
/// Checked like Hylo's SOL price: the right account and owner, fully verified, fresh, a narrow band.
pub fn usdc_price(acc: &AccountInfo, clock: &Clock) -> Result<(u128, u128, u128)> {
    require_keys_eq!(acc.key(), USDC_USD_PRICE, ShortsError::BadOracle);
    require_keys_eq!(*acc.owner, PYTH_PUSH_RECEIVER_ID, ShortsError::BadOracle);
    let o = acc.try_borrow_data()?;
    require!(
        o.len() >= OFF_PYTH_POSTED_SLOT + 8
            && o[..8] == PRICE_UPDATE_DISCRIMINATOR
            && o[OFF_PYTH_VERIFICATION] == 1
            && o[OFF_PYTH_VERIFICATION + 1..OFF_PYTH_PRICE] == USDC_USD_FEED_ID,
        ShortsError::OracleRejected
    );
    let price = rd_u64(&o, OFF_PYTH_PRICE) as i64;
    let conf = rd_u64(&o, OFF_PYTH_CONF) as u128;
    let exponent = rd_u64(&o, OFF_PYTH_EXPONENT) as u32 as i32;
    let publish_time = rd_u64(&o, OFF_PYTH_PUBLISH_TIME) as i64;
    require!(price > 0 && (-9..=-2).contains(&exponent), ShortsError::OracleRejected);
    require!(
        publish_time > 0 && publish_time.saturating_add(USDC_PRICE_MAX_AGE_SECS) >= clock.unix_timestamp,
        ShortsError::OracleRejected
    );
    let scale = 10u128.pow((9 + exponent) as u32);
    let spot = price as u128 * scale;
    let conf = conf * scale;
    require!(conf * E4 <= spot * USDC_PRICE_MAX_CONF_BPS, ShortsError::OracleRejected);
    Ok((spot, spot - conf, spot + conf))
}

/// Hylo's view with the xAsset's NAV in the pool's stable. Hylo prices in dollars; a hyUSD pool
/// counts hyUSD as Hylo does, a USDC pool turns each NAV into USDC with Pyth's USDC/USD, widening
/// the band: the low NAV at USDC's upper bound, the high NAV at its lower bound (research/01 §53).
/// So the reserve, the debt, a buy and a sale are all counted in USDC as it trades, not as $1.
pub fn load_in(
    hylo: &AccountInfo,
    oracle: &AccountInfo,
    usdc_oracle: &AccountInfo,
    stable_mint: Pubkey,
    xasset_supply: u64,
    clock: &Clock,
) -> Result<HyloView> {
    let mut h = load(hylo, oracle, xasset_supply, clock)?;
    if stable_mint == USDC_MINT {
        let (spot, lo, hi) = usdc_price(usdc_oracle, clock)?;
        h.nav_lo = h.nav_lo * E9 / hi;
        h.nav_mid = h.nav_mid * E9 / spot;
        h.nav_hi = ceil_div(h.nav_hi * E9, lo);
        require!(h.nav_lo > 0, ShortsError::HyloDepegged);
    }
    Ok(h)
}

/// Calls Hylo's swap as the pool's vault authority.
/// `stable_to_lever`: true buys the xAsset with hyUSD, false sells it for hyUSD.
pub fn swap<'info>(
    accounts: &[AccountInfo<'info>],
    stable_to_lever: bool,
    amount: u64,
    signer_seeds: &[&[&[u8]]],
) -> Result<()> {
    require!(accounts.len() == SWAP_ACCOUNTS, ShortsError::BadHyloAccounts);
    let metas = accounts
        .iter()
        .enumerate()
        .map(|(i, a)| AccountMeta {
            pubkey: *a.key,
            is_signer: i == SWAP_USER,
            is_writable: SWAP_WRITABLE[i],
        })
        .collect();
    let mut data = Vec::with_capacity(17);
    data.extend_from_slice(if stable_to_lever { &IX_STABLE_TO_LEVER } else { &IX_LEVER_TO_STABLE });
    data.extend_from_slice(&amount.to_le_bytes());
    data.push(0); // slippage_config: None. The caller checks the price from the vaults' balances.
    let ix = Instruction { program_id: HYLO_PROGRAM_ID, accounts: metas, data };
    invoke_signed(&ix, accounts, signer_seeds).map_err(Into::into)
}
