//! The posted routes. The pool never trades at market: it posts a price against
//! the xAsset's NAV and anyone may fill it.
//!
//!   buy route   the short is under its band: the pool sells idle lender xAsset
//!               for USDC at an ask that is 10 bps over NAV at the edge and falls
//!               to 10 bps under it at the outer bound.
//!   sell route  the short is over its band or closing: the pool buys xAsset
//!               back with the short's USDC at a bid that is 10 bps under NAV at
//!               the edge and rises to 110 bps over it at the outer bound.
//!   A fill trades at one price, read at the leverage it leaves the book at, as
//!   Hylo prices its own rebalances (research/01 §102, 13 §5).
//!   net         two shorts that need opposite trades swap debt at NAV, for free.
//!
//! Who pays the spread. Every rebalance settles at NAV: the book's debt moves by the
//! hyUSD it gains or spends, valued at NAV, and the gap between the route's price and
//! NAV is the lenders' gain or loss, as Hylo settles its rebalance trades against its
//! Earn Pool (research/01 §35, §95). A new book is in the band from its first second, so
//! its first fill is a rebalance too, aimed at the inner edge; its buyer paid the spread up
//! front to the lenders (shorts.rs). Only a closing (wiped) book pays its own spread.

use anchor_lang::prelude::*;
use anchor_spl::token::{Mint, Token, TokenAccount};

use super::earn::{charge_cost, pull_hyusd};
use super::{pay_from_vault, pay_into_vault};
use crate::constants::*;
use crate::error::ShortsError;
use crate::hylo::{self, ceil_div};
use crate::math::*;
use crate::state::*;

#[derive(Accounts)]
pub struct FillRoute<'info> {
    pub filler: Signer<'info>,
    #[account(mut)]
    pub pool: Box<Account<'info, Pool>>,
    #[account(mut, has_one = pool)]
    pub short: Box<Account<'info, Short>>,
    /// CHECK: the pool's vault authority. Writable because a sell fill may withdraw sHYUSD in its name.
    #[account(mut, seeds = [VAULT_AUTH_SEED, pool.key().as_ref()], bump = pool.vault_auth_bump)]
    pub vault_auth: UncheckedAccount<'info>,
    #[account(mut, token::mint = pool.xasset_mint, token::authority = filler)]
    pub filler_xasset: Box<Account<'info, TokenAccount>>,
    #[account(mut, token::mint = pool.stable_mint, token::authority = filler)]
    pub filler_stable: Box<Account<'info, TokenAccount>>,
    #[account(mut, address = pool.xasset_vault)]
    pub xasset_vault: Box<Account<'info, TokenAccount>>,
    #[account(mut, address = pool.stable_vault)]
    pub stable_vault: Box<Account<'info, TokenAccount>>,
    /// CHECK: Hylo's state account, checked in `hylo::load`.
    #[account(address = pool.hylo_state)]
    pub hylo_state: UncheckedAccount<'info>,
    /// CHECK: the price account Hylo reads, checked in `hylo::load`.
    #[account(address = pool.oracle)]
    pub oracle: UncheckedAccount<'info>,
    /// CHECK: Pyth's USDC/USD price account, checked in `hylo::usdc_price` (used by a USDC pool).
    #[account(address = USDC_USD_PRICE)]
    pub usdc_oracle: UncheckedAccount<'info>,
    #[account(address = pool.xasset_mint)]
    pub xasset_mint: Box<Account<'info, Mint>>,
    pub token_program: Program<'info, Token>,
    // A sell fill appends Hylo's 14 user_withdraw accounts when the vault is short of hyUSD.
}

/// The filler buys up to `max_xasset` from the pool at the buy route's ask,
/// paying no more than `limit_price_e9` hyUSD per xAsset.
pub fn handle_fill_buy_route(ctx: Context<FillRoute>, max_xasset: u64, limit_price_e9: u64) -> Result<()> {
    let clock = Clock::get()?;
    let now = clock.unix_timestamp;
    let h = hylo::load_in(&ctx.accounts.hylo_state, &ctx.accounts.oracle, &ctx.accounts.usdc_oracle, ctx.accounts.pool.stable_mint, ctx.accounts.xasset_mint.supply, &clock)?;
    let params = ctx.accounts.pool.params;
    let idle = ctx.accounts.pool.idle;

    let short = &mut ctx.accounts.short;
    let v = short_view(short.reserve, short.debt, &h);
    refresh_short(short, &v, &params, now);
    let side = short.route_side;
    require!(side == SIDE_BUY, ShortsError::RouteClosed);
    // One price for the whole fill, read at the leverage it leaves the book at (math::route_quote).
    let (rp, x) = route_quote(side, short, &v, &h, &params, max_xasset, idle);
    require!(rp.price <= limit_price_e9 as u128, ShortsError::PriceLimit);
    // A rebalance is sized and booked at NAV: the short owes the hyUSD it gained, at NAV.
    // The ask's distance from NAV is the lenders' gain or loss.
    let rebalance = at_nav(short);
    require!(x > 0, ShortsError::NothingToFill);
    let cost128 = ceil_div(x * rp.price, E9);
    let owed = if rebalance { nav_debt(cost128, h.nav_mid, true) } else { x };
    let cost = u64::try_from(cost128).map_err(|_| ShortsError::Math)?;
    let owed = u64::try_from(owed).map_err(|_| ShortsError::Math)?;
    let x = x as u64;

    pay_into_vault(
        ctx.accounts.filler.to_account_info(),
        ctx.accounts.filler_stable.to_account_info(),
        ctx.accounts.stable_vault.to_account_info(),
        cost,
    )?;
    pay_from_vault(
        ctx.accounts.pool.key(),
        ctx.accounts.pool.vault_auth_bump,
        ctx.accounts.vault_auth.to_account_info(),
        ctx.accounts.xasset_vault.to_account_info(),
        ctx.accounts.filler_xasset.to_account_info(),
        x,
    )?;

    let short = &mut ctx.accounts.short;
    short.debt = short.debt.checked_add(owed).ok_or(ShortsError::Math)?;
    short.reserve = short.reserve.checked_add(cost).ok_or(ShortsError::Math)?;
    let after = short_view(short.reserve, short.debt, &h);
    refresh_short(short, &after, &params, now);
    let pool = &mut ctx.accounts.pool;
    pool.idle -= x;
    pool.debt = pool.debt.checked_add(owed).ok_or(ShortsError::Math)?;
    pool.reserve = pool.reserve.checked_add(cost).ok_or(ShortsError::Math)?;
    // The fill's gain or loss reaches yxSOL's withdrawal value now (research/01 §124).
    crate::fees::vest_at_once(pool, lenders_xasset(owed as i128, -(x as i128)));

    msg!(
        "XS fill kind=buy_route xasset={} stable={} price_e9={} bps={} nav_e9={} debt={} lenders={}",
        x,
        cost,
        rp.price,
        rp.bps,
        h.nav_mid,
        owed,
        lenders_xasset(owed as i128, -(x as i128))
    );
    log_short("after", &ctx.accounts.short, &h, &params, ctx.accounts.pool.idle, now);
    Ok(())
}

/// The filler sells up to `max_xasset` to the pool at the sell route's bid,
/// for no less than `limit_price_e9` hyUSD per xAsset.
pub fn handle_fill_sell_route(ctx: Context<FillRoute>, max_xasset: u64, limit_price_e9: u64) -> Result<()> {
    let clock = Clock::get()?;
    let now = clock.unix_timestamp;
    let h = hylo::load_in(&ctx.accounts.hylo_state, &ctx.accounts.oracle, &ctx.accounts.usdc_oracle, ctx.accounts.pool.stable_mint, ctx.accounts.xasset_mint.supply, &clock)?;
    let params = ctx.accounts.pool.params;

    let short = &mut ctx.accounts.short;
    let v = short_view(short.reserve, short.debt, &h);
    refresh_short(short, &v, &params, now);
    let side = short.route_side;
    require!(side == SIDE_SELL, ShortsError::RouteClosed);
    // One price for the whole fill, read at the leverage it leaves the book at (math::route_quote).
    let (rp, x) = route_quote(side, short, &v, &h, &params, max_xasset, 0);
    require!(rp.price >= limit_price_e9 as u128, ShortsError::PriceLimit);
    // A rebalance repays debt worth, at NAV, the hyUSD the short spent.
    // The bid's distance from NAV is the lenders' gain or loss.
    let rebalance = at_nav(short);
    require!(x > 0, ShortsError::NothingToFill);
    let pay128 = x * rp.price / E9;
    let repaid = if rebalance { nav_debt(pay128, h.nav_mid, false).min(short.debt as u128) } else { x };
    let pay = u64::try_from(pay128).map_err(|_| ShortsError::Math)?;
    let repaid = repaid as u64;
    let x = x as u64;
    let pool_key = ctx.accounts.pool.key();
    let pulled = pull_hyusd(
        pool_key,
        &mut ctx.accounts.pool,
        ctx.accounts.vault_auth.key(),
        &mut ctx.accounts.stable_vault,
        pay,
        ctx.remaining_accounts,
    )?;
    require!(ctx.accounts.stable_vault.amount >= pay, ShortsError::EarnShort);
    charge_cost(&mut ctx.accounts.pool, &mut ctx.accounts.short, pulled.cost, pay)?;

    pay_into_vault(
        ctx.accounts.filler.to_account_info(),
        ctx.accounts.filler_xasset.to_account_info(),
        ctx.accounts.xasset_vault.to_account_info(),
        x,
    )?;
    pay_from_vault(
        ctx.accounts.pool.key(),
        ctx.accounts.pool.vault_auth_bump,
        ctx.accounts.vault_auth.to_account_info(),
        ctx.accounts.stable_vault.to_account_info(),
        ctx.accounts.filler_stable.to_account_info(),
        pay,
    )?;

    let short = &mut ctx.accounts.short;
    short.debt -= repaid;
    short.reserve = short.reserve.checked_sub(pay).ok_or(ShortsError::Math)?;
    let after = short_view(short.reserve, short.debt, &h);
    refresh_short(short, &after, &params, now);
    let pool = &mut ctx.accounts.pool;
    pool.idle = pool.idle.checked_add(x).ok_or(ShortsError::Math)?;
    pool.debt = pool.debt.checked_sub(repaid).ok_or(ShortsError::Math)?;
    pool.reserve = pool.reserve.checked_sub(pay).ok_or(ShortsError::Math)?;
    // The fill's gain or loss reaches yxSOL's withdrawal value now (research/01 §124).
    crate::fees::vest_at_once(pool, lenders_xasset(-(repaid as i128), x as i128));

    msg!(
        "XS fill kind=sell_route xasset={} stable={} price_e9={} bps={} nav_e9={} debt={} lenders={}",
        x,
        pay,
        rp.price,
        rp.bps,
        h.nav_mid,
        repaid,
        lenders_xasset(-(repaid as i128), x as i128)
    );
    log_short("after", &ctx.accounts.short, &h, &params, ctx.accounts.pool.idle, now);
    Ok(())
}

#[derive(Accounts)]
pub struct Net<'info> {
    pub pool: Box<Account<'info, Pool>>,
    /// The short with its sell route open: it owes too much xAsset.
    #[account(mut, has_one = pool)]
    pub short_over: Box<Account<'info, Short>>,
    /// The short with its buy route open: it should owe more.
    #[account(mut, has_one = pool)]
    pub short_under: Box<Account<'info, Short>>,
    /// CHECK: Hylo's state account, checked in `hylo::load`.
    #[account(address = pool.hylo_state)]
    pub hylo_state: UncheckedAccount<'info>,
    /// CHECK: the price account Hylo reads, checked in `hylo::load`.
    #[account(address = pool.oracle)]
    pub oracle: UncheckedAccount<'info>,
    /// CHECK: Pyth's USDC/USD price account, checked in `hylo::usdc_price` (used by a USDC pool).
    #[account(address = USDC_USD_PRICE)]
    pub usdc_oracle: UncheckedAccount<'info>,
    #[account(address = pool.xasset_mint)]
    pub xasset_mint: Box<Account<'info, Mint>>,
}

/// Moves debt from an over-levered (or closing) short to an under-levered one at
/// NAV. No token moves and nobody is paid a spread: the hyUSD that backs the
/// debt changes books inside the same vault. Anyone may call it.
pub fn handle_net(ctx: Context<Net>, max_xasset: u64) -> Result<()> {
    require_keys_neq!(ctx.accounts.short_over.key(), ctx.accounts.short_under.key(), ShortsError::SameShort);
    let clock = Clock::get()?;
    let now = clock.unix_timestamp;
    let h = hylo::load_in(&ctx.accounts.hylo_state, &ctx.accounts.oracle, &ctx.accounts.usdc_oracle, ctx.accounts.pool.stable_mint, ctx.accounts.xasset_mint.supply, &clock)?;
    let params = ctx.accounts.pool.params;
    let idle = ctx.accounts.pool.idle;

    let over = &mut ctx.accounts.short_over;
    let under = &mut ctx.accounts.short_under;
    let (vo, vu) = (short_view(over.reserve, over.debt, &h), short_view(under.reserve, under.debt, &h));
    refresh_short(over, &vo, &params, now);
    refresh_short(under, &vu, &params, now);
    // Inside a close, a counter that a filler or Hylo's swap filled first (between the
    // close's prepare and its landing) nets nothing instead of reverting the close: the
    // close_on_hylo / close_now that follows buys back the whole debt. Netting less
    // moves no value; between two open shorts the keeper's net stays strict.
    let soft = over.closing && over.route_side == SIDE_SELL;
    if soft && under.route_side != SIDE_BUY {
        msg!("XS net skipped: the other short has no buy route open");
        return Ok(());
    }
    require!(over.route_side == SIDE_SELL && under.route_side == SIDE_BUY, ShortsError::RouteClosed);

    let x = sell_fill(over, &vo, &h, &params, h.nav_mid)
        .min(buy_fill(under, &vu, &h, &params, h.nav_mid, u64::MAX))
        .min(max_xasset as u128);
    if soft && x == 0 {
        msg!("XS net skipped: nothing left to net");
        return Ok(());
    }
    require!(x > 0, ShortsError::NothingToFill);
    let value = u64::try_from(x * h.nav_mid / E9).map_err(|_| ShortsError::Math)?;
    let x = x as u64;

    over.debt -= x;
    over.reserve = over.reserve.checked_sub(value).ok_or(ShortsError::Math)?;
    under.debt = under.debt.checked_add(x).ok_or(ShortsError::Math)?;
    under.reserve = under.reserve.checked_add(value).ok_or(ShortsError::Math)?;
    let (vo, vu) = (short_view(over.reserve, over.debt, &h), short_view(under.reserve, under.debt, &h));
    refresh_short(over, &vo, &params, now);
    refresh_short(under, &vu, &params, now);

    msg!("XS fill kind=net xasset={} stable={} price_e9={} bps=0 nav_e9={} debt={} lenders=0", x, value, h.nav_mid, h.nav_mid, x);
    log_short("over", &ctx.accounts.short_over, &h, &params, idle, now);
    log_short("under", &ctx.accounts.short_under, &h, &params, idle, now);
    Ok(())
}

#[derive(Accounts)]
pub struct Poke<'info> {
    #[account(mut)]
    pub pool: Box<Account<'info, Pool>>,
    #[account(mut, has_one = pool)]
    pub short: Box<Account<'info, Short>>,
    /// CHECK: Hylo's state account, checked in `hylo::load`.
    #[account(address = pool.hylo_state)]
    pub hylo_state: UncheckedAccount<'info>,
    /// CHECK: the price account Hylo reads, checked in `hylo::load`.
    #[account(address = pool.oracle)]
    pub oracle: UncheckedAccount<'info>,
    /// CHECK: Pyth's USDC/USD price account, checked in `hylo::usdc_price` (used by a USDC pool).
    #[account(address = USDC_USD_PRICE)]
    pub usdc_oracle: UncheckedAccount<'info>,
    #[account(address = pool.xasset_mint)]
    pub xasset_mint: Box<Account<'info, Mint>>,
}

/// Re-reads Hylo, opens or closes the short's route (starting its clock), and
/// logs the short's leverage and the route's quote. Anyone may call it.
pub fn handle_poke(ctx: Context<Poke>) -> Result<()> {
    let clock = Clock::get()?;
    let now = clock.unix_timestamp;
    let h = hylo::load_in(&ctx.accounts.hylo_state, &ctx.accounts.oracle, &ctx.accounts.usdc_oracle, ctx.accounts.pool.stable_mint, ctx.accounts.xasset_mint.supply, &clock)?;
    let params = ctx.accounts.pool.params;
    // The live book pays the borrow rate up to now (interest.rs). The app pokes it every few minutes.
    if ctx.accounts.short.key() == ctx.accounts.pool.book {
        crate::interest::accrue(&mut ctx.accounts.pool, &mut ctx.accounts.short, &h, now)?;
    }
    let short = &mut ctx.accounts.short;
    let v = short_view(short.reserve, short.debt, &h);
    refresh_short(short, &v, &params, now);
    log_hylo(&h);
    log_short("poke", &ctx.accounts.short, &h, &params, ctx.accounts.pool.idle, now);
    Ok(())
}
