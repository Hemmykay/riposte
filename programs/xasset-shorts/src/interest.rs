//! The borrow rate (research/01 §47, §52). The reserve is USDC and earns nothing, so lenders are
//! paid by the book: a yearly rate on what its xAsset debt is worth, charged by the second
//! from the book's reserve into the lenders' harvest pot. `convert_harvest` then turns that
//! pot into xAsset for lenders, as it did the Earn Pool's yield. The protocol keeps
//! `HARVEST_FEE_BPS` of it, as it kept of each Earn harvest.
//!
//! Each pool has its own base rate (xSOL 5%, an xBTC pool could be 5–6%). On top of it sits Hylo's
//! multiplier, mirrored (docs.hylo.so, Hylo Equations, "Borrow Rate Curve"): Hylo keys it on its
//! collateral ratio, we key it on the book's leverage on SOL, and the band's edges are Hylo's
//! points in leverage terms (L = CR / (CR - 1)):
//!   over the sell trigger (3.857x, Hylo's CR under 135%)      no charge, the book is stressed
//!   from the buy trigger up (2.538x, Hylo's 135–165%)          1x the base
//!   between the buy trigger and the buy route's outer edge     straight line from 1x to the ceiling
//!   at or under the outer edge (2.333x, Hylo's CR over 175%)   the ceiling, 2x to start (1x–5x)
//! Low leverage that stays is the book short of lent xAsset, as high CR is Hylo short of eHYUSD:
//! the higher rate pays lenders more to bring xAsset in.

use anchor_lang::prelude::*;

use crate::constants::*;
use crate::error::ShortsError;
use crate::hylo::HyloView;
use crate::math::short_view;
use crate::state::*;

pub const YEAR_SECS: u128 = 31_536_000;
/// Highest rate the base times the ceiling may reach: 100% a year.
pub const MAX_BORROW_RATE_BPS: u32 = 10_000;
/// The first base rate for the xSOL pool, 5% a year (owner, research/01 §129; was 4%), and the
/// multiplier's ceiling, 2x (Hylo's today).
pub const START_RATE_BASE_BPS: u32 = 500;
pub const START_RATE_MULT_BPS: u32 = 20_000;
/// The ceiling may be set from 1x to 5x, as Hylo allows.
pub const MAX_RATE_MULT_BPS: u32 = 50_000;

/// The multiplier on the base rate for a book at `lev_e4` on SOL, in bps of 1x (10,000 = 1x).
pub fn multiplier_bps(pool: &Pool, lev_e4: u128) -> u128 {
    let p = &pool.params;
    let (pause, start, full) = (p.sell_trigger_lev_e4 as u128, p.buy_trigger_lev_e4 as u128, p.buy_outer_lev_e4 as u128);
    let ceiling = (pool.rate_mult_bps as u128).max(E4);
    if lev_e4 > pause {
        0
    } else if lev_e4 >= start {
        E4
    } else if lev_e4 > full {
        E4 + (ceiling - E4) * (start - lev_e4) / (start - full).max(1)
    } else {
        ceiling
    }
}

/// The yearly borrow rate now, in bps, for a book at `lev_e4` on SOL.
pub fn rate_bps(pool: &Pool, lev_e4: u128) -> u128 {
    pool.rate_base_bps as u128 * multiplier_bps(pool, lev_e4) / E4
}

/// Checks what the admin sets: a base and a ceiling from 1x to 5x, their product at most 100% a year.
pub fn valid_rate(base: u32, mult: u32) -> bool {
    mult >= E4 as u32 && mult <= MAX_RATE_MULT_BPS && (base as u128) * (mult as u128) / E4 <= MAX_BORROW_RATE_BPS as u128
}

/// Charges `short` the borrow rate since the pool last charged it. Never takes more than the
/// book's equity, so the charge alone can't wipe it. Returns the USDC charged.
pub fn accrue(pool: &mut Pool, short: &mut Short, h: &HyloView, now: i64) -> Result<u64> {
    let since = pool.accrued_at;
    pool.accrued_at = now;
    if since == 0 || now <= since || short.debt == 0 || short.closing {
        return Ok(0);
    }
    let v = short_view(short.reserve, short.debt, h);
    // A stressed book (over the sell trigger, or wiped) is not charged for the time, as Hylo charges nothing under 135% CR.
    let rate = rate_bps(pool, v.lev_e4);
    if v.equity <= 0 || rate == 0 {
        return Ok(0);
    }
    let due = v.debt_value * rate * (now - since) as u128 / (E4 * YEAR_SECS);
    let due = u64::try_from(due.min(v.equity as u128)).map_err(|_| ShortsError::Math)?;
    if due == 0 {
        // Too small to charge yet: keep the clock where it was so it adds up.
        pool.accrued_at = since;
        return Ok(0);
    }
    short.reserve -= due;
    pool.reserve = pool.reserve.checked_sub(due).ok_or(ShortsError::Math)?;
    let cut = (due as u128 * HARVEST_FEE_BPS / E4) as u64;
    crate::fees::book_protocol(pool, cut)?;
    pool.harvest_hyusd = pool.harvest_hyusd.checked_add(due - cut).ok_or(ShortsError::Math)?;
    pool.interest_paid = pool.interest_paid.checked_add(due).ok_or(ShortsError::Math)?;
    msg!("XS accrue id={} due={} rate_bps={} lev_e4={} secs={} debt_value={}", short.id, due, rate, v.lev_e4, now - since, v.debt_value);
    Ok(due)
}

/// Charges the pool's live book its borrow rate up to this second before a lender's door prices a
/// claim, so a yxSOL bought or paid now counts the interest earned so far and a lender who joins
/// mid-epoch pays for it (research/01 §102). `book` is the pool's book, or the pool itself when it
/// has none. Hylo is read only when there is a book.
pub fn accrue_book(
    pool: &mut Pool,
    pool_key: Pubkey,
    book: &AccountInfo,
    hylo_state: &AccountInfo,
    oracle: &AccountInfo,
    usdc_oracle: &AccountInfo,
    supply: u64,
    clock: &Clock,
) -> Result<()> {
    if pool.book == Pubkey::default() {
        require_keys_eq!(book.key(), pool_key, ShortsError::NotTheBook);
        return Ok(());
    }
    require_keys_eq!(book.key(), pool.book, ShortsError::NotTheBook);
    require!(*book.owner == crate::ID && book.is_writable, ShortsError::NotTheBook);
    let mut short = {
        let data = book.try_borrow_data()?;
        Short::try_deserialize(&mut &data[..])?
    };
    require_keys_eq!(short.pool, pool_key, ShortsError::NotTheBook);
    let h = crate::hylo::load_in(hylo_state, oracle, usdc_oracle, pool.stable_mint, supply, clock)?;
    if accrue(pool, &mut short, &h, clock.unix_timestamp)? > 0 {
        let mut data = book.try_borrow_mut_data()?;
        let mut w: &mut [u8] = &mut data[..];
        short.try_serialize(&mut w)?;
    }
    Ok(())
}
