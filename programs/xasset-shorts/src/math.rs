//! A short's leverage, which route it has open, the route's price, and how much
//! a fill may trade. Formulas are derived in research/08 section 4.
//!
//! For a short with reserve R (hyUSD) and debt q (xAsset), xAsset NAV n and the
//! xAsset's own leverage on SOL L:
//!   D = q * n          what the debt is worth
//!   E = R - D          the short's equity
//!   leverage on SOL = L * D / E

use anchor_lang::prelude::*;

use crate::constants::*;
use crate::hylo::HyloView;
use crate::state::*;

pub struct ShortView {
    pub debt_value: u128,
    pub equity: i128,
    /// Leverage on SOL. 0 with no debt, u128::MAX when the equity is gone.
    pub lev_e4: u128,
}

pub fn short_view(reserve: u64, debt: u64, h: &HyloView) -> ShortView {
    let debt_value = debt as u128 * h.nav_mid / E9;
    let equity = reserve as i128 - debt_value as i128;
    let lev_e4 = if debt == 0 {
        0
    } else if equity <= 0 {
        u128::MAX
    } else {
        h.lev_e4 * debt_value / equity as u128
    };
    ShortView { debt_value, equity, lev_e4 }
}

/// Which route the short should have open now.
/// A new short buys until it reaches the open target. After that, nothing trades
/// between the two triggers, and a route stays open only until the short is back
/// at the edge it crossed.
pub fn route_side(s: &Short, v: &ShortView, p: &Params) -> u8 {
    if s.closing {
        return if s.debt > 0 { SIDE_SELL } else { SIDE_NONE };
    }
    if s.trim {
        let target = p.target_lev_e4 as u128;
        return if v.lev_e4 - v.lev_e4 / 1_000 > target { SIDE_SELL } else { SIDE_NONE };
    }
    if !s.banded {
        let target = p.target_lev_e4 as u128;
        return if v.lev_e4 + v.lev_e4 / 1_000 < target { SIDE_BUY } else { SIDE_NONE };
    }
    if v.lev_e4 >= p.sell_trigger_lev_e4 as u128 {
        return SIDE_SELL;
    }
    // A new book has no debt yet and opens its buy route at once (research/01 §95).
    if v.equity > 0 && v.lev_e4 <= p.buy_trigger_lev_e4 as u128 {
        return SIDE_BUY;
    }
    SIDE_NONE
}

/// Marks the short as opened once it has reached the target, closes a wiped short,
/// then sets its route.
///
/// A short whose reserve no longer covers its debt is wiped. The shorter's value stops
/// at zero: they can lose their deposit and nothing more. The program closes the short
/// for them, so its sell route buys the debt back with whatever reserve is left, at the
/// route's last price. What the reserve cannot buy is the lenders' loss (`write_off`).
pub fn refresh_short(s: &mut Short, v: &ShortView, p: &Params, now: i64) {
    if s.debt > 0 && v.equity <= 0 && !s.closing {
        s.closing = true;
        msg!("XS wiped id={} reserve={} debt={} debt_value={}", s.id, s.reserve, s.debt, v.debt_value);
    }
    if !s.banded && v.debt_value > 0 && v.lev_e4 < u128::MAX {
        let target = p.target_lev_e4 as u128;
        if v.lev_e4 + v.lev_e4 / 1_000 >= target {
            s.banded = true;
        }
    }
    // A trimmed short is back at the target once it is within 0.1% above it.
    if s.trim && (s.closing || v.lev_e4 == 0 || v.lev_e4 - v.lev_e4 / 1_000 <= p.target_lev_e4 as u128) {
        s.trim = false;
    }
    let side = route_side(s, v, p);
    sync_route(s, side, now);
}

/// Leverage a fill aims at. Opening aims at the published target. A later trade
/// aims just inside the edge the short crossed (0.1%), not back at the target. Aiming
/// exactly at the edge left rounding a hair past it, so the route stayed open and
/// was filled again for a few atoms at a time.
fn aim_e4(s: &Short, side: u8, p: &Params) -> i128 {
    if side == SIDE_SELL && s.trim {
        p.target_lev_e4 as i128
    } else if side == SIDE_SELL {
        let t = p.sell_trigger_lev_e4 as i128;
        t - t / 1_000
    } else if s.banded {
        let t = p.buy_trigger_lev_e4 as i128;
        t + t / 1_000
    } else {
        p.target_lev_e4 as i128
    }
}

/// Records the side and when it changed (shown by the app; it does not move the price).
pub fn sync_route(s: &mut Short, side: u8, now: i64) {
    if s.route_side != side {
        s.route_side = side;
        s.route_since = now;
    }
}

#[derive(Clone, Copy)]
pub struct RoutePrice {
    /// The route's own price against NAV, in bps.
    pub bps: i128,
    /// The route's own price.
    pub own: u128,
    /// The price a filler gets: the route's own price, never worse for the pool
    /// than Hylo's swap when that swap is open in the same direction.
    pub price: u128,
    /// True when Hylo's swap is open in this direction and is now the better option.
    pub hylo_better: bool,
}

fn line(x: i128, x0: i128, y0: i128, x1: i128, y1: i128) -> i128 {
    y0 + (y1 - y0) * (x - x0) / (x1 - x0).max(1)
}

/// A route's price against NAV, in bps, with the book at leverage `lev_e4`. This is Hylo's own
/// rule: the price comes from where leverage is between the bounds, not from a clock (01 §20).
///   sell route  `sell_start` at the sell trigger (3.857x), a straight line to the knee (5x), a
///               second one to `sell_end` at the outer bound (6x), flat past both ends
///   buy route   `buy_start` at the buy trigger (2.538x), a straight line to `buy_end` at the
///               outer bound (2.333x), flat past both ends
pub fn curve_bps(side: u8, lev_e4: u128, p: &Params) -> i128 {
    let lev = lev_e4.min(u32::MAX as u128) as i128;
    if side == SIDE_SELL {
        let (trigger, outer) = (p.sell_trigger_lev_e4 as i128, p.sell_outer_lev_e4 as i128);
        let (start, end) = (p.sell_start_bps as i128, p.sell_end_bps as i128);
        let (knee, knee_bps) = (p.sell_knee_lev_e3 as i128 * 10, p.sell_knee_bps as i128);
        if lev <= trigger {
            start
        } else if lev >= outer {
            end
        } else if knee > trigger && knee < outer {
            if lev <= knee { line(lev, trigger, start, knee, knee_bps) } else { line(lev, knee, knee_bps, outer, end) }
        } else {
            line(lev, trigger, start, outer, end)
        }
    } else {
        let (trigger, outer) = (p.buy_trigger_lev_e4 as i128, p.buy_outer_lev_e4 as i128);
        let (start, end) = (p.buy_start_bps as i128, p.buy_end_bps as i128);
        if lev >= trigger {
            start
        } else if lev <= outer {
            end
        } else {
            line(trigger - lev, 0, start, trigger - outer, end)
        }
    }
}

/// The route's price in bps for this short at leverage `lev_e4`. A closing or wiped book, a trim
/// and a book not yet opened are their holders' own trades and pay the route's last price.
pub fn route_bps(side: u8, s: &Short, lev_e4: u128, p: &Params) -> i128 {
    if side == SIDE_SELL && (s.closing || s.trim) {
        p.sell_end_bps as i128
    } else if side == SIDE_BUY && !s.banded {
        p.buy_end_bps as i128
    } else {
        curve_bps(side, lev_e4, p)
    }
}

/// The route's price with the book at leverage `lev_e4`.
///
/// The spread sits on the side of Pyth's confidence band that protects the pool,
/// as Hylo mints at the upper bound and redeems at the lower one: the pool buys
/// xAsset from the lower-bound NAV and sells it from the upper-bound NAV.
pub fn route_price_at(side: u8, s: &Short, lev_e4: u128, h: &HyloView, p: &Params) -> RoutePrice {
    let bps = route_bps(side, s, lev_e4, p);
    let base = if side == SIDE_SELL { h.nav_lo } else { h.nav_hi };
    let own = (base as i128 * (E4 as i128 + bps) / E4 as i128) as u128;
    let (price, hylo_better) = if side == SIDE_SELL && h.can_buy {
        (own.min(h.buy_price()), h.buy_price() <= own)
    } else if side == SIDE_BUY && h.can_sell {
        (own.max(h.sell_price()), h.sell_price() >= own)
    } else {
        (own, false)
    };
    RoutePrice { bps, own, price, hylo_better }
}

/// The route's price where the book stands now: what the smallest fill gets. `_now` is not
/// used; there is no clock.
pub fn route_price(side: u8, s: &Short, v: &ShortView, h: &HyloView, p: &Params, _now: i64) -> RoutePrice {
    route_price_at(side, s, v.lev_e4, h, p)
}

/// The book's leverage once its debt has moved by `change` xAsset, valued at NAV with its equity
/// unchanged: where a rebalance leaves it, since a rebalance settles at NAV.
pub fn lev_after(v: &ShortView, h: &HyloView, change: i128) -> u128 {
    if v.equity <= 0 {
        return u128::MAX;
    }
    let debt_value = (v.debt_value as i128 + change * h.nav_mid as i128 / E9 as i128).max(0) as u128;
    h.lev_e4 * debt_value / v.equity as u128
}

/// One fill of the short's route: its price and the xAsset traded, for a filler offering up to
/// `max_xasset`.
///
/// A rebalance is priced as Hylo prices its own (research/01 §102; SDK `rebalance/pricing.rs`,
/// `projected_rebalance_*_state`): the whole fill trades at one price, read at the leverage the
/// fill leaves the book at, projected at NAV. A filler who takes the whole route lands the book
/// at the edge and gets the edge's price; only a small fill far from the edge gets the far price.
/// Opening, closing and trimming are sized and priced at the route's last price, as before.
pub fn route_quote(side: u8, s: &Short, v: &ShortView, h: &HyloView, p: &Params, max_xasset: u64, idle: u64) -> (RoutePrice, u128) {
    let max = max_xasset as u128;
    if !at_nav(s) {
        let rp = route_price_at(side, s, v.lev_e4, h, p);
        return (rp, route_fill(side, s, v, h, p, rp.price, idle).min(max));
    }
    let nav = h.nav_mid;
    if side == SIDE_SELL {
        // Debt the book repays, at NAV, to be back just inside its sell trigger.
        let cut = sell_fill(s, v, h, p, nav);
        let rp = route_price_at(side, s, lev_after(v, h, -(cut.min(max) as i128)), h, p);
        (rp, max.min(cut * nav / rp.price.max(1)))
    } else {
        // Debt the book takes on, at NAV, to be back just inside its buy trigger.
        let add = buy_fill(s, v, h, p, nav, u64::MAX);
        let rp = route_price_at(side, s, lev_after(v, h, add.min(max).min(idle as u128) as i128), h, p);
        (rp, max.min(add * nav / rp.price.max(1)).min(idle as u128))
    }
}

/// xAsset the pool buys back at `price` to bring the short down to the high edge
/// (all of the debt when the short is closing). Never more than the reserve can pay.
///   x = (L*D - T*E) / (L*n - T*(price - n))
pub fn sell_fill(s: &Short, v: &ShortView, h: &HyloView, p: &Params, price: u128) -> u128 {
    let debt = s.debt as u128;
    let want = if s.closing {
        debt
    } else {
        let (l, t) = (h.lev_e4 as i128, aim_e4(s, SIDE_SELL, p));
        let (n, pr) = (h.nav_mid as i128, price as i128);
        let num = l * v.debt_value as i128 - t * v.equity;
        let den = l * n - t * (pr - n);
        if num <= 0 {
            0
        } else if den <= 0 {
            debt
        } else {
            num as u128 * E9 / den as u128
        }
    };
    want.min(debt).min(spendable(s.reserve) as u128 * E9 / price.max(1))
}

/// A rebalance: the short is open (it has reached its target) and is not closing.
/// A rebalance settles at NAV for the short, and the route's spread is the lenders'
/// gain or loss, as Hylo settles its rebalance trades against its Earn Pool. Opening
/// and closing are the shorter's own trades, so the short pays their spread.
pub fn at_nav(s: &Short) -> bool {
    s.banded && !s.closing && !s.trim
}

/// Debt a NAV-settled trade moves for `stable` hyUSD, rounded the lenders' way:
/// up when the short owes more, down when it repays.
pub fn nav_debt(stable: u128, nav: u128, up: bool) -> u128 {
    if up {
        (stable * E9).div_ceil(nav.max(1))
    } else {
        stable * E9 / nav.max(1)
    }
}

/// The lenders' gain (or loss, negative) in xAsset from one fill: debt the pool is
/// now owed against xAsset that left its idle balance, or came back to it.
pub fn lenders_xasset(debt_change: i128, idle_change: i128) -> i128 {
    debt_change + idle_change
}

/// The reserve a fill may spend: all of it but room for the Earn Pool's withdrawal fee and its
/// rounding, which is charged to this short if its payment needs sHYUSD sold.
pub fn spendable(reserve: u64) -> u64 {
    reserve
        .saturating_sub((reserve as u128 * EARN_COST_BPS / E4) as u64)
        .saturating_sub(EARN_COST_ATOMS)
}

/// xAsset the pool lends out and sells at `price` to bring the short up to its aim:
/// the open target, or the low edge once the short has been opened.
///   x = (T*E - L*D) / (L*n - T*(price - n))
pub fn buy_fill(s: &Short, v: &ShortView, h: &HyloView, p: &Params, price: u128, idle: u64) -> u128 {
    if s.closing {
        return 0;
    }
    debt_room(v, h, aim_e4(s, SIDE_BUY, p), price).min(idle as u128)
}

/// New xAsset debt, taken on at `price`, that brings a short up to leverage `t` (times 1e4).
///   x = (T*E - L*D) / (L*n - T*(price - n))
pub fn debt_room(v: &ShortView, h: &HyloView, t: i128, price: u128) -> u128 {
    if v.equity <= 0 {
        return 0;
    }
    let l = h.lev_e4 as i128;
    let (n, pr) = (h.nav_mid as i128, price as i128);
    let num = t * v.equity - l * v.debt_value as i128;
    let den = l * n - t * (pr - n);
    if num <= 0 || den <= 0 {
        return 0;
    }
    num as u128 * E9 / den as u128
}

/// xAsset debt, paid off at `price` from the reserve, that brings a short down to leverage `t`.
///   x = (L*D - T*E) / (L*n - T*(price - n))
pub fn debt_cut_room(v: &ShortView, h: &HyloView, t: i128, price: u128) -> u128 {
    if v.equity <= 0 {
        return 0;
    }
    let l = h.lev_e4 as i128;
    let (n, pr) = (h.nav_mid as i128, price as i128);
    let num = l * v.debt_value as i128 - t * v.equity;
    let den = l * n - t * (pr - n);
    if num <= 0 || den <= 0 {
        return 0;
    }
    num as u128 * E9 / den as u128
}

/// The highest leverage the lenders' pot may lever a short to when it becomes xAsset
/// (`convert_harvest`): just inside the sell route's edge, where that route's own fills aim.
pub fn pot_cap_e4(p: &Params) -> i128 {
    let t = p.sell_trigger_lev_e4 as i128;
    t - t / 1_000
}

/// xAsset a filler trades on the short's route at `price`. A rebalance is sized at NAV,
/// since the short settles there; opening and closing are sized at the route's price.
pub fn route_fill(side: u8, s: &Short, v: &ShortView, h: &HyloView, p: &Params, price: u128, idle: u64) -> u128 {
    let nav = at_nav(s);
    if side == SIDE_SELL {
        if nav {
            sell_fill(s, v, h, p, h.nav_mid) * h.nav_mid / price.max(1)
        } else {
            sell_fill(s, v, h, p, price)
        }
    } else if nav {
        (buy_fill(s, v, h, p, h.nav_mid, u64::MAX) * h.nav_mid / price.max(1)).min(idle as u128)
    } else {
        buy_fill(s, v, h, p, price, idle)
    }
}

pub fn log_hylo(h: &HyloView) {
    msg!(
        "XS hylo sol_e9={} cr_e9={} lev_e4={} nav_e9={} can_buy={} can_sell={} buy_e9={} sell_e9={}",
        h.price_e9,
        h.cr_e9.min(u64::MAX as u128),
        h.lev_e4,
        h.nav_mid,
        h.can_buy as u8,
        h.can_sell as u8,
        h.buy_price(),
        h.sell_price()
    );
}

/// One line with the short's state and its route's quote, for keepers and for the demo.
pub fn log_short(tag: &str, s: &Short, h: &HyloView, p: &Params, idle: u64, now: i64) {
    let v = short_view(s.reserve, s.debt, h);
    // The quote is for a filler who takes the whole route; `first_bps` is what the smallest fill gets.
    let (bps, own, price, fill, hylo_better, first_bps) = if s.route_side == SIDE_NONE {
        (0, 0, 0, 0, false, 0)
    } else {
        let (rp, fill) = route_quote(s.route_side, s, &v, h, p, u64::MAX, idle);
        (rp.bps, rp.own, rp.price, fill, rp.hylo_better, route_price(s.route_side, s, &v, h, p, now).bps)
    };
    // What the USDC door can take (`lend_stable`): new debt up to the buy trigger at the upper NAV
    // (research/01 §173), not capped by idle xAsset, because the door spends none.
    let door = if s.closing { 0 } else { debt_room(&v, h, p.buy_trigger_lev_e4 as i128, h.nav_hi.max(1)) };
    // What lenders may take out as USDC (`withdraw_stable`): debt down to the sell trigger, at the lower NAV
    // (research/01 §176); `exit_last` down to the target, open only when a claim can't leave as xAsset.
    let exit = if s.closing { 0 } else { debt_cut_room(&v, h, p.sell_trigger_lev_e4 as i128, h.nav_lo.max(1)).min(s.debt as u128) };
    let exit_last = if s.closing { 0 } else { debt_cut_room(&v, h, p.target_lev_e4 as i128, h.nav_lo.max(1)).min(s.debt as u128) };
    msg!(
        "XS short tag={} id={} reserve={} debt={} lev_e4={} side={} bps={} own_e9={} price_e9={} fill={} hylo_better={} door={} exit={} exit_last={} first_bps={}",
        tag,
        s.id,
        s.reserve,
        s.debt,
        v.lev_e4.min(99_999_999),
        s.route_side,
        bps,
        own,
        price,
        fill,
        hylo_better as u8,
        door,
        exit,
        exit_last,
        first_bps
    );
}
