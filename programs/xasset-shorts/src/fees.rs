//! The protocol's fees (owner, 8 Dec, research/01 §38), shaped like Hylo's: a toll on the way
//! into and out of a short, as Hylo charges to mint and redeem xSOL, plus the 5% cut of each
//! Earn Pool harvest. The lender doors take Hylo's own hyUSD and eHYUSD fees, below.
//!
//! rxSOL's fees follow the book's leverage after the trade, in three zones, as xSOL's follow
//! Hylo's collateral ratio (research/01 §103; hylo.so/transparency?tab=config, 9 Dec):
//!   zone                         buying rxSOL   selling rxSOL
//!   up to the sell trigger       0.50%          0.50%
//!   sell trigger to outer bound  0.25%          4%
//!   over the outer bound         0%             8%
//! Buying lowers the book's leverage, so it gets cheaper as leverage spikes; selling raises it,
//! so it gets dearer. No fee depends on how much xAsset is idle: the borrow multiplier already
//! pays lenders when more is needed (owner, research/01 §103).
//!
//! A selling fee is the protocol's, all of it, as Hylo's redeem fee goes to its fee vault (owner,
//! research/01 §131; the even split with the book of §106 is withdrawn). The zone is the worse of the
//! book's leverage before and after the sale, Hylo's rule. No out-of-band charge to lenders (research/01 §134).
//! - Buying listed shares: 10 bps of the price, paid by the buyer, to the protocol.
//!
//! The rest of the protocol's income is the protocol's (`fee_hyusd`). There is no automatic lender
//! backstop (owner, research/01 §82): when a wiped short leaves debt, lenders carry it unless the
//! admin chooses to cover it (`cover_loss`), as Hylo's Earn Pool depositors carry theirs.
//! Route spreads still go to lenders and fillers, and the share fees stay in each short.

use crate::constants::{E12, E4, INSTANT_VEST_MAX_BPS};
use crate::error::ShortsError;
use crate::state::{Params, Pool};
use anchor_lang::prelude::*;

/// By zone: up to the sell trigger, from there to the outer bound, over the outer bound.
// The normal level is 0.50% (owner, research/01 §135; 0.30% until then). The middle buy step
// stays half of it, as Hylo's 1% / 0.5% / 0%.
pub const OPEN_FEE_BPS: [u128; 3] = [50, 25, 0];
pub const CLOSE_FEE_BPS: [u128; 3] = [50, 400, 800];
pub const TRADE_FEE_BPS: u128 = 10;

// ---- yxSOL's doors, priced as Hylo prices hyUSD and eHYUSD (owner, research/01 §90, §92) ----
//
// yxSOL is our hyUSD and eHYUSD in one token, xAsset our dollar, the book's USDC our collateral.
// So each lender door takes the fee of the Hylo door it mirrors, from Hylo's own code
// (hylo-core/src/fees/curves.rs, live config read 7 Dec), keyed on the book's leverage turned
// into Hylo's collateral ratio, CR = L / (L - 1), as the borrow multiplier is (interest.rs):
//   lend xAsset    = mint hyUSD with USDC           flat 0%
//   withdraw xAsset = Earn withdrawal                           0.1% flat, from idle only (owner,
//                                                               01 §129: was 0.1% + 0.2%)
//   lend USDC      = mint hyUSD with SOL            Hylo's mint curve, 0.800% at 150% (3x) to
//                                                   0.605% at 170% (2.43x) and under; shut over 3x
//   withdraw USDC  = Earn withdrawal + redeem hyUSD for SOL   0.1% + Hylo's redeem curve, 0% at
//                                                   130% (4.33x) and over, 0.2% at 150% (3x);
//                                                   shut under 3x
// The cheapest exit is the one that helps the book, as Hylo's routing makes it (12 §8). Fees are
// in 1e-5 (Hylo's N5): 800 is 0.800%. USDC fees are the protocol's (`fee_hyusd`), xAsset fees stay
// in the vault outside the lenders' claim (`fee_xasset`), as Hylo's go to its fee vault.
pub const FEE_SCALE: u64 = 100_000;
/// The Earn Pool's withdrawal fee, `pool_config.withdrawal_fee`, 0.1% live.
pub const EARN_EXIT_FEE: u64 = 100;
/// hyUSD minted with USDC: flat 0%. Redeemed for USDC: flat 0.2%.
pub const BUFFER_MINT_FEE: u64 = 0;
pub const BUFFER_REDEEM_FEE: u64 = 200;
const MINT_FEE: [(u64, u64); 21] = [
    (150_000, 800), (151_000, 780), (152_000, 750), (153_000, 740), (154_000, 720), (155_000, 710),
    (156_000, 700), (157_000, 690), (158_000, 680), (159_000, 670), (160_000, 660), (161_000, 650),
    (162_000, 650), (163_000, 640), (164_000, 630), (165_000, 630), (166_000, 620), (167_000, 610),
    (168_000, 610), (169_000, 605), (170_000, 605),
];
const REDEEM_FEE: [(u64, u64); 11] = [
    (130_000, 0), (132_000, 45), (134_000, 77), (135_000, 91), (137_000, 113), (138_000, 123),
    (140_000, 140), (141_000, 148), (143_000, 162), (145_000, 174), (150_000, 200),
];
/// Hylo's 150%: hyUSD is minted with collateral at and over it, redeemed for collateral under it.
pub const MINT_THRESHOLD_CR_E5: u64 = 150_000;

/// Straight lines between the points, flat beyond the ends, as `FixInterp::saturating_interpolate`.
fn interp(points: &[(u64, u64)], x: u64) -> u64 {
    let (first, last) = (points[0], points[points.len() - 1]);
    if x <= first.0 {
        return first.1;
    }
    if x >= last.0 {
        return last.1;
    }
    for w in points.windows(2) {
        let ((x0, y0), (x1, y1)) = (w[0], w[1]);
        if x <= x1 {
            let (y0, y1, t, span) = (y0 as i128, y1 as i128, (x - x0) as i128, (x1 - x0) as i128);
            return (y0 + (y1 - y0) * t / span) as u64;
        }
    }
    last.1
}

/// The book's leverage on SOL (times 1e4) as Hylo's collateral ratio (times 1e5).
pub fn cr_e5(lev_e4: u128) -> u64 {
    if lev_e4 <= E4 {
        return u64::MAX;
    }
    (lev_e4 * FEE_SCALE as u128 / (lev_e4 - E4)).min(u64::MAX as u128) as u64
}

/// Fee to lend USDC (Hylo's mint fee curve), or None at or over the buy trigger (2.538x): a
/// lender's USDC never moves the book's leverage inside the neutral range (owner, research/01 §173).
/// From there up it is swapped to xAsset first and lent as xAsset (`lend`). Under the trigger the
/// door takes it, and only up to the trigger (`handle_lend_stable`, `math::door`).
pub fn usdc_lend_fee(lev_e4: u128, p: &Params) -> Option<u64> {
    if lev_e4 >= p.buy_trigger_lev_e4 as u128 {
        return None;
    }
    Some(interp(&MINT_FEE, cr_e5(lev_e4)))
}
/// Fee to withdraw yxSOL as USDC (the Earn Pool's fee plus Hylo's redeem curve), or None under the
/// target, where Hylo does not redeem into the pool.
pub fn usdc_exit_fee(lev_e4: u128) -> Option<u64> {
    let cr = cr_e5(lev_e4);
    if cr >= MINT_THRESHOLD_CR_E5 { None } else { Some(EARN_EXIT_FEE + interp(&REDEEM_FEE, cr)) }
}

/// Fee to withdraw yxSOL as xAsset: the Earn Pool's 0.1% alone (owner, research/01 §129). It was the
/// Earn Pool's fee plus the buffer's redeem fee, 0.3%, which a lender paid back only after months.
pub const XASSET_EXIT_FEE: u64 = EARN_EXIT_FEE;

/// `amount` less `fee` (in 1e-5), and the fee, rounded up.
pub fn take_fee_e5(amount: u64, fee: u64) -> (u64, u64) {
    let f = ((amount as u128 * fee as u128 + FEE_SCALE as u128 - 1) / FEE_SCALE as u128) as u64;
    (amount - f.min(amount), f.min(amount))
}

fn bps_of(amount: u64, bps: u128) -> u64 {
    // Rounded up, so a fee is never 0 on a real amount.
    ((amount as u128 * bps).div_ceil(E4)) as u64
}

/// The fee zone for the book at leverage `lev_e4` on SOL: 0 up to the sell trigger, 1 from there
/// to the sell route's outer bound, 2 over it.
pub fn zone(lev_e4: u128, p: &Params) -> usize {
    if lev_e4 > p.sell_outer_lev_e4 as u128 {
        2
    } else if lev_e4 > p.sell_trigger_lev_e4 as u128 {
        1
    } else {
        0
    }
}

/// The protocol's fee on `amount` USDC put into the book, by the leverage that leaves it at.
pub fn open_fee(amount: u64, lev_after_e4: u128, p: &Params) -> u64 {
    match OPEN_FEE_BPS[zone(lev_after_e4, p)] {
        0 => 0,
        bps => bps_of(amount, bps),
    }
}

/// The fee on `payout` USDC leaving the book, by the zone of `lev_e4`: the worse of the book's
/// leverage before and after the sale (Hylo's rule, research/01 §131). All of it is the protocol's.
pub fn close_fee(payout: u64, lev_e4: u128, p: &Params) -> u64 {
    bps_of(payout, CLOSE_FEE_BPS[zone(lev_e4, p)]).min(payout)
}

/// The protocol's fee when a whole book is paid out (its last holder closing it, or a wiped
/// book's remainder): the normal fee, since no book is left to protect.
pub fn close_fee_flat(payout: u64) -> u64 {
    bps_of(payout, CLOSE_FEE_BPS[0])
}

pub fn trade_fee(cost: u64) -> u64 {
    bps_of(cost, TRADE_FEE_BPS)
}

/// Books protocol income that is already in the pool's USDC, all to the protocol's own pot.
/// A backstop left by an older build (before research/01 §82) joins it the first time.
pub fn book_protocol(pool: &mut Pool, amount: u64) -> Result<u64> {
    if pool.backstop_hyusd > 0 {
        pool.fee_hyusd = pool.fee_hyusd.checked_add(pool.backstop_hyusd).ok_or(ShortsError::Math)?;
        pool.backstop_hyusd = 0;
    }
    pool.fee_hyusd = pool.fee_hyusd.checked_add(amount).ok_or(ShortsError::Math)?;
    pool.protocol_income = pool.protocol_income.checked_add(amount).ok_or(ShortsError::Math)?;
    Ok(amount)
}

/// Books hyUSD that belongs to lenders. It joins the harvest and becomes xAsset the same way.
pub fn book_lenders(pool: &mut Pool, amount: u64) -> Result<()> {
    pool.harvest_hyusd = pool.harvest_hyusd.checked_add(amount).ok_or(ShortsError::Math)?;
    pool.lender_fees = pool.lender_fees.checked_add(amount).ok_or(ShortsError::Math)?;
    Ok(())
}

/// Rebalancing P&L reaches yxSOL's withdrawal value as it happens (research/01 §124), as Hylo
/// settles its rebalance P&L into the Earn Pool with each fill and eHYUSD's price moves with it.
/// Borrow interest and the Earn harvest still vest once an epoch (`vest_if_due`). `lenders` is the
/// change in what lenders own, xAsset atoms: a gain lifts the vested value by its share per claim,
/// at most `INSTANT_VEST_MAX_BPS` of it per event (the rest waits for the vest); a loss lowers it
/// by all of it, so the gap left for the vest (interest earned this epoch) stays what it was.
pub fn vest_at_once(pool: &mut Pool, lenders: i128) {
    if pool.lent == 0 || pool.vested_e12 == 0 || lenders == 0 {
        return;
    }
    let v = pool.vested_e12 as u128;
    let d = lenders.unsigned_abs() * E12 / pool.lent as u128;
    let next = if lenders > 0 { v + d.min(v * INSTANT_VEST_MAX_BPS / E4) } else { v.saturating_sub(d) };
    pool.vested_e12 = next.min(u64::MAX as u128) as u64;
}
