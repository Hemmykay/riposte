//! The lender pool: creation, lending the xAsset, taking it back.

use anchor_lang::prelude::*;
use anchor_spl::associated_token::AssociatedToken;
use anchor_spl::token::{Mint, Token, TokenAccount};

use super::{pay_from_vault, pay_into_vault};
use crate::constants::*;
use crate::error::ShortsError;
use crate::hylo::{self, ceil_div};
use crate::math::{debt_cut_room, debt_room, lev_after, nav_debt, pot_cap_e4, refresh_short, route_price_at, short_view, spendable};
use crate::fees::FEE_SCALE;
use crate::state::*;

#[derive(Accounts)]
pub struct InitPool<'info> {
    #[account(mut)]
    pub admin: Signer<'info>,
    #[account(
        init,
        payer = admin,
        space = 8 + Pool::INIT_SPACE,
        seeds = [POOL_SEED, xasset_mint.key().as_ref()],
        bump
    )]
    pub pool: Box<Account<'info, Pool>>,
    /// CHECK: data-less program address that owns the two vaults and signs for them.
    #[account(seeds = [VAULT_AUTH_SEED, pool.key().as_ref()], bump)]
    pub vault_auth: UncheckedAccount<'info>,
    pub xasset_mint: Box<Account<'info, Mint>>,
    pub stable_mint: Box<Account<'info, Mint>>,
    #[account(
        init,
        payer = admin,
        associated_token::mint = xasset_mint,
        associated_token::authority = vault_auth
    )]
    pub xasset_vault: Box<Account<'info, TokenAccount>>,
    #[account(
        init,
        payer = admin,
        associated_token::mint = stable_mint,
        associated_token::authority = vault_auth
    )]
    pub stable_vault: Box<Account<'info, TokenAccount>>,
    /// CHECK: Hylo's state account. Owner, type and both mints are checked in the handler.
    pub hylo_state: UncheckedAccount<'info>,
    pub token_program: Program<'info, Token>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
}

pub fn handle_init_pool(ctx: Context<InitPool>, params: Params) -> Result<()> {
    require!(params.is_valid(), ShortsError::BadParams);
    let (hylo_stable, lever_mint, oracle) = hylo::hylo_config(&ctx.accounts.hylo_state)?;
    // The reserve's stable: Hylo's own, or USDC (research/01 §47).
    let stable_mint = ctx.accounts.stable_mint.key();
    require!(stable_mint == hylo_stable || stable_mint == USDC_MINT, ShortsError::MintMismatch);
    require_keys_eq!(lever_mint, ctx.accounts.xasset_mint.key(), ShortsError::MintMismatch);

    let pool = &mut ctx.accounts.pool;
    pool.admin = ctx.accounts.admin.key();
    pool.xasset_mint = lever_mint;
    pool.stable_mint = stable_mint;
    pool.hylo_state = ctx.accounts.hylo_state.key();
    pool.oracle = oracle;
    pool.xasset_vault = ctx.accounts.xasset_vault.key();
    pool.stable_vault = ctx.accounts.stable_vault.key();
    pool.lent = 0;
    pool.idle = 0;
    pool.debt = 0;
    pool.reserve = 0;
    pool.params = params;
    pool.bump = ctx.bumps.pool;
    pool.vault_auth_bump = ctx.bumps.vault_auth;
    pool.hylo_mode = HYLO_WHEN_BETTER;
    pool.shorts_paused = false;
    pool.lending_paused = false;
    pool.reserve_cap = 0;
    pool.pending_admin = Pubkey::default();
    pool.fee_xasset = 0;
    pool.earn_principal = 0;
    pool.bad_debt = 0;
    pool.earn_nav_e12 = 0;
    pool.earn_epoch = 0;
    pool.harvest_hyusd = 0;
    pool.fee_hyusd = 0;
    pool.harvested_xasset = 0;
    pool.backstop_hyusd = 0;
    pool.covered_hyusd = 0;
    pool.protocol_income = 0;
    pool.lender_fees = 0;
    pool.book = Pubkey::default();
    pool.book_count = 0;
    pool.rate_base_bps = crate::interest::START_RATE_BASE_BPS;
    pool.rate_mult_bps = crate::interest::START_RATE_MULT_BPS;
    pool.rate_spare = [0; 2];
    pool.accrued_at = 0;
    pool.interest_paid = 0;
    pool.vest_epoch = Clock::get()?.epoch;
    pool.vested_e12 = E12 as u64;
    msg!("XS init_pool target_e4={} sell_e4={} buy_e4={}", params.target_lev_e4, params.sell_trigger_lev_e4, params.buy_trigger_lev_e4);
    Ok(())
}

#[derive(Accounts)]
pub struct Lend<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,
    #[account(mut)]
    pub pool: Box<Account<'info, Pool>>,
    #[account(
        init_if_needed,
        payer = owner,
        space = 8 + Lender::INIT_SPACE,
        seeds = [LENDER_SEED, pool.key().as_ref(), owner.key().as_ref()],
        bump
    )]
    pub lender: Box<Account<'info, Lender>>,
    #[account(mut, token::mint = pool.xasset_mint, token::authority = owner)]
    pub owner_xasset: Box<Account<'info, TokenAccount>>,
    #[account(mut, address = pool.xasset_vault)]
    pub xasset_vault: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
    /// CHECK: Hylo's state account, checked in `hylo::load`. Prices the lenders' harvested hyUSD.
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
    /// CHECK: the pool's live book, or the pool itself when it has none: its interest is charged up
    /// to now before the claim is priced (`interest::accrue_book`, research/01 §102).
    #[account(mut)]
    pub book: UncheckedAccount<'info>,
}


/// What lenders own between them in xAsset: the idle xAsset and what the shorts owe.
fn assets(pool: &Pool) -> u128 {
    pool.idle as u128 + pool.debt as u128
}

/// The same, plus the lenders' harvested hyUSD that has not become xAsset yet (`harvest_hyusd`:
/// Earn yield, the scarce opening fees, a wiped short's dust and the admin's covers), valued
/// at `nav`. Leaving the pot out let anyone lend just before `convert_harvest`, call it, and
/// withdraw with most of the pot. A new claim values the pot at the lower NAV (more xAsset,
/// so the claim costs more) and a withdrawal at the upper NAV that `convert_harvest` pays.
fn assets_with_pot(pool: &Pool, nav: u128) -> u128 {
    assets(pool) + pool.harvest_hyusd as u128 * E9 / nav.max(1)
}

/// The NAVs the pot is valued at, (low, high), read from Hylo only when there is a pot, so an empty
/// pot never makes a lender's door depend on Hylo's oracle. Low for a new claim, high for a
/// withdrawal and for the vest.
fn pot_navs(pool: &Pool, hylo_state: &AccountInfo, oracle: &AccountInfo, usdc_oracle: &AccountInfo, supply: u64) -> Result<(u128, u128)> {
    if pool.harvest_hyusd == 0 {
        return Ok((1, 1));
    }
    let h = hylo::load_in(hylo_state, oracle, usdc_oracle, pool.stable_mint, supply, &Clock::get()?)?;
    Ok((h.nav_lo, h.nav_hi))
}

/// One claim's full value now, xAsset times 1e12, the pot at `nav`.
fn full_e12(pool: &Pool, nav: u128) -> u128 {
    if pool.lent == 0 {
        return E12;
    }
    assets_with_pot(pool, nav) * E12 / pool.lent as u128
}

/// Vests the lenders' yield once a Solana epoch (research/01 §74), as Hylo compounds eHYUSD at the
/// end of each epoch: the claim's withdrawal value moves up to its full value, pending yield and
/// all. Runs first in every lend and withdrawal of a new epoch, and on its own (`settle_epoch`,
/// open to anyone) so the value steps at the epoch's start even when nobody trades. Returns
/// whether it vested.
pub(crate) fn vest_if_due(pool: &mut Pool, nav_hi: u128, epoch: u64) -> bool {
    if pool.lent == 0 {
        pool.vest_epoch = epoch;
        pool.vested_e12 = E12 as u64;
        return false;
    }
    if epoch <= pool.vest_epoch {
        return false;
    }
    let before = pool.vested_e12;
    pool.vested_e12 = full_e12(pool, nav_hi).min(u64::MAX as u128) as u64;
    pool.vest_epoch = epoch;
    msg!("XS vest epoch={} vested_e12={} prev_e12={} lent={} pot={}", epoch, pool.vested_e12, before, pool.lent, pool.harvest_hyusd);
    true
}

/// xAsset one claim pays on withdrawal now, times 1e12: its full value, but no more than the value
/// fixed at the last vest. Yield earned since then vests at the next epoch; a loss counts at once.
fn exit_e12(pool: &Pool, nav_hi: u128) -> u128 {
    let full = full_e12(pool, nav_hi);
    if pool.vested_e12 == 0 { full } else { full.min(pool.vested_e12 as u128) }
}

/// Lenders may not come in or go out while Hylo has harvested this epoch and this pool has not
/// booked its share yet: that yield would otherwise go to whoever times a deposit around `harvest`.
/// `harvest` is open to anyone; the app puts it in front of the deposit or withdrawal.
fn require_harvested(pool: &Pool, hylo_state: &AccountInfo) -> Result<()> {
    if pool.earn_nav_e12 == 0 {
        return Ok(());
    }
    let epoch = Clock::get()?.epoch;
    if pool.earn_epoch < epoch && hylo::yield_harvest_epoch(hylo_state)? == epoch {
        return err!(ShortsError::HarvestFirst);
    }
    Ok(())
}

/// The claim credited for `amount` of the xAsset brought in. Every claim is worth
/// `(idle + debt + pot) / lent` xAsset: less after a write-off, more after a harvest. The new claim
/// is priced at that ratio, so the new lender gets back what they brought, takes no share of
/// an earlier loss and no share of earlier yield. A claim of 0 is refused: the xAsset would be
/// a gift to the other lenders.
fn claim_for(pool: &Pool, amount: u64, nav_lo: u128) -> Result<u64> {
    if pool.lent == 0 {
        return Ok(amount);
    }
    let a = assets_with_pot(pool, nav_lo);
    require!(a > 0, ShortsError::DoorShut);
    let claim = u64::try_from(amount as u128 * pool.lent as u128 / a).map_err(|_| error!(ShortsError::Math))?;
    require!(claim > 0, ShortsError::AmountTooSmall);
    Ok(claim)
}

fn take_fee(amount: u64, fee_e5: u64) -> Result<(u64, u64)> {
    let (net, fee) = crate::fees::take_fee_e5(amount, fee_e5);
    require!(net > 0, ShortsError::AmountTooSmall);
    Ok((net, fee))
}

/// Starts a new day's count when the day has changed.
fn roll_day(pool: &mut Pool, now: i64) {
    let day = now.div_euclid(86_400);
    if pool.redeem_day != day {
        pool.redeem_day = day;
        pool.redeem_used = 0;
    }
}

/// The daily allowance for yxSOL leaving as xAsset (owner, research/01 §103), as Hylo caps its
/// redemptions per day. In one day lenders may take the larger of the admin's cap and the idle
/// xAsset over what the buy route needs to walk the book from its outer bound back to its edge
/// (the hold: the book's debt times trigger/outer less one). So xAsset over the hold always
/// leaves freely, and the hold itself is drawn into only up to the cap. Every withdrawal counts
/// against the day and every xAsset lent gives room back. 0 = no cap.
fn draw_allowance(pool: &mut Pool, gross: u64, nav: u128, now: i64) -> Result<()> {
    roll_day(pool, now);
    if pool.redeem_cap == 0 {
        return Ok(());
    }
    let p = pool.params;
    let hold = pool.debt as u128 * (p.buy_trigger_lev_e4 - p.buy_outer_lev_e4) as u128 / p.buy_outer_lev_e4.max(1) as u128;
    let free = (pool.idle as u128).saturating_sub(hold);
    let used = pool.redeem_used as u128 + gross as u128 * nav / E9;
    require!(gross as u128 <= free || used <= pool.redeem_cap as u128, ShortsError::RedeemCap);
    pool.redeem_used = used.min(u64::MAX as u128) as u64;
    Ok(())
}

/// Whether `gross` xAsset could leave the vault now: idle holds it and the daily allowance takes it.
/// The same test as `withdraw_lend` makes, without spending anything.
fn xasset_can_leave(pool: &Pool, gross: u64, nav: u128, now: i64) -> bool {
    if gross > pool.idle {
        return false;
    }
    let mut p = pool.clone();
    draw_allowance(&mut p, gross, nav, now).is_ok()
}

fn refill_allowance(pool: &mut Pool, xasset: u64, nav: u128, now: i64) {
    roll_day(pool, now);
    pool.redeem_used = pool.redeem_used.saturating_sub((xasset as u128 * nav / E9).min(u64::MAX as u128) as u64);
}

/// Lenders keep an xAsset claim. Lending xAsset is free, as minting hyUSD with USDC is on Hylo
/// (fees.rs, research/01 §92).
pub fn handle_lend(ctx: Context<Lend>, amount: u64) -> Result<()> {
    require!(amount > 0, ShortsError::AmountTooSmall);
    require!(!ctx.accounts.pool.lending_paused, ShortsError::Paused);
    require_harvested(&ctx.accounts.pool, &ctx.accounts.hylo_state)?;
    {
        let a = &ctx.accounts;
        let (pool_key, book, hs, or, uo, supply) = (a.pool.key(), a.book.to_account_info(), a.hylo_state.to_account_info(), a.oracle.to_account_info(), a.usdc_oracle.to_account_info(), a.xasset_mint.supply);
        crate::interest::accrue_book(&mut ctx.accounts.pool, pool_key, &book, &hs, &or, &uo, supply, &Clock::get()?)?;
    }
    let (credited, fee) = take_fee(amount, crate::fees::BUFFER_MINT_FEE)?;
    let (nav_lo, nav_hi) = pot_navs(&ctx.accounts.pool, &ctx.accounts.hylo_state, &ctx.accounts.oracle, &ctx.accounts.usdc_oracle, ctx.accounts.xasset_mint.supply)?;
    vest_if_due(&mut ctx.accounts.pool, nav_hi, Clock::get()?.epoch);
    let claim = claim_for(&ctx.accounts.pool, credited, nav_lo)?;
    pay_into_vault(
        ctx.accounts.owner.to_account_info(),
        ctx.accounts.owner_xasset.to_account_info(),
        ctx.accounts.xasset_vault.to_account_info(),
        amount,
    )?;
    let lender = &mut ctx.accounts.lender;
    lender.pool = ctx.accounts.pool.key();
    lender.owner = ctx.accounts.owner.key();
    lender.amount = lender.amount.checked_add(claim).ok_or(ShortsError::Math)?;
    lender.bump = ctx.bumps.lender;
    let pool = &mut ctx.accounts.pool;
    pool.lent = pool.lent.checked_add(claim).ok_or(ShortsError::Math)?;
    pool.idle = pool.idle.checked_add(credited).ok_or(ShortsError::Math)?;
    pool.fee_xasset = pool.fee_xasset.checked_add(fee).ok_or(ShortsError::Math)?;
    refill_allowance(pool, credited, nav_hi, Clock::get()?.unix_timestamp);
    msg!("XS lend amount={} credited={} fee={} lent={} idle={}", amount, claim, fee, pool.lent, pool.idle);
    Ok(())
}

#[derive(Accounts)]
pub struct WithdrawLend<'info> {
    pub owner: Signer<'info>,
    #[account(mut)]
    pub pool: Box<Account<'info, Pool>>,
    #[account(
        mut,
        seeds = [LENDER_SEED, pool.key().as_ref(), owner.key().as_ref()],
        bump = lender.bump
    )]
    pub lender: Box<Account<'info, Lender>>,
    /// CHECK: the pool's vault authority.
    #[account(seeds = [VAULT_AUTH_SEED, pool.key().as_ref()], bump = pool.vault_auth_bump)]
    pub vault_auth: UncheckedAccount<'info>,
    #[account(mut, token::mint = pool.xasset_mint)]
    pub owner_xasset: Box<Account<'info, TokenAccount>>,
    #[account(mut, address = pool.xasset_vault)]
    pub xasset_vault: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
    /// CHECK: Hylo's state account, checked in `hylo::load`. Prices the lenders' harvested hyUSD.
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
    /// CHECK: the pool's live book, or the pool itself when it has none: its interest is charged up
    /// to now before the claim is priced (`interest::accrue_book`, research/01 §102).
    #[account(mut)]
    pub book: UncheckedAccount<'info>,
}

/// Scaffold: a lender takes back idle xAsset only. In the design, an exit past
/// the idle amount opens the sell route on the shorts instead of queueing.
/// `amount` is the claim given up. It returns `amount * (idle + debt + pot) / lent` xAsset, but no
/// more than the value fixed at the last vest (`exit_e12`): its share of any written-off debt is
/// taken off at once, its share of the yield once it has vested. It is paid from idle xAsset; the
/// pot and the unvested yield it leaves behind are the other lenders'.
pub fn handle_withdraw_lend(ctx: Context<WithdrawLend>, amount: u64) -> Result<()> {
    require!(amount > 0 && amount <= ctx.accounts.lender.amount, ShortsError::AmountTooSmall);
    require_harvested(&ctx.accounts.pool, &ctx.accounts.hylo_state)?;
    {
        let a = &ctx.accounts;
        let (pool_key, book, hs, or, uo, supply) = (a.pool.key(), a.book.to_account_info(), a.hylo_state.to_account_info(), a.oracle.to_account_info(), a.usdc_oracle.to_account_info(), a.xasset_mint.supply);
        crate::interest::accrue_book(&mut ctx.accounts.pool, pool_key, &book, &hs, &or, &uo, supply, &Clock::get()?)?;
    }
    let (_, nav) = pot_navs(&ctx.accounts.pool, &ctx.accounts.hylo_state, &ctx.accounts.oracle, &ctx.accounts.usdc_oracle, ctx.accounts.xasset_mint.supply)?;
    vest_if_due(&mut ctx.accounts.pool, nav, Clock::get()?.epoch);
    let gross = u64::try_from(amount as u128 * exit_e12(&ctx.accounts.pool, nav) / E12)
        .map_err(|_| ShortsError::Math)?;
    require!(gross <= ctx.accounts.pool.idle, ShortsError::NotEnoughIdle);
    draw_allowance(&mut ctx.accounts.pool, gross, nav, Clock::get()?.unix_timestamp)?;
    // The Earn Pool's fee plus the buffer's redeem fee, 0.3% flat, as Hylo charges to go from eHYUSD
    // to USDC (fees.rs, research/01 §92). Scarce idle xAsset no longer adds 8%: Hylo's USDC buffer
    // pays out at its flat fee while it holds USDC, and so does ours while it holds xAsset.
    let (received, fee) = take_fee(gross, crate::fees::XASSET_EXIT_FEE)?;
    pay_from_vault(
        ctx.accounts.pool.key(),
        ctx.accounts.pool.vault_auth_bump,
        ctx.accounts.vault_auth.to_account_info(),
        ctx.accounts.xasset_vault.to_account_info(),
        ctx.accounts.owner_xasset.to_account_info(),
        received,
    )?;
    ctx.accounts.lender.amount -= amount;
    let pool = &mut ctx.accounts.pool;
    pool.lent -= amount;
    pool.idle -= gross;
    pool.fee_xasset = pool.fee_xasset.checked_add(fee).ok_or(ShortsError::Math)?;
    msg!("XS withdraw_lend amount={} received={} fee={} value={} lent={} idle={}", amount, received, fee, gross, pool.lent, pool.idle);
    Ok(())
}

#[derive(Accounts)]
pub struct LendStable<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,
    #[account(mut)]
    pub pool: Box<Account<'info, Pool>>,
    #[account(
        init_if_needed,
        payer = owner,
        space = 8 + Lender::INIT_SPACE,
        seeds = [LENDER_SEED, pool.key().as_ref(), owner.key().as_ref()],
        bump
    )]
    pub lender: Box<Account<'info, Lender>>,
    /// The short that wants dollars: its buy route is open. The hyUSD becomes that short's reserve
    /// and this lender is owed the xSOL the short takes on, so no xSOL leaves the vault.
    /// Only the live book, so its interest is the one charged first (research/01 §102).
    #[account(mut, has_one = pool, address = pool.book)]
    pub short: Box<Account<'info, Short>>,
    #[account(mut, token::mint = pool.stable_mint, token::authority = owner)]
    pub owner_stable: Box<Account<'info, TokenAccount>>,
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
    pub system_program: Program<'info, System>,
}

/// Mint a lender claim with USDC, at NAV and with no fee, whenever the book is under its target
/// leverage, and only up to the target. This is the mirror of minting hyUSD with collateral on
/// Hylo, which levers xSOL up, is open at 150% and over and is capped at 150%
/// (`max_mintable_stablecoin`; research/01 §85, §89). It does not wait for the buy route or the
/// band's edge: the band is there because a route's trade costs the book a spread, and this
/// costs it none.
/// Scarce idle xSOL does not shut this door: no idle xSOL is spent here, where the route would
/// spend it, as Hylo's USDC reserve rule limits its own rebalance buy and not its hyUSD mint.
///
/// No xAsset moves. The short takes on `x` of debt and its reserve grows by the hyUSD,
/// exactly as if it had sold `x` at NAV; the lender is owed that `x`. So `debt` and `lent`
/// grow by `x` and `idle` does not change.
pub fn handle_lend_stable(ctx: Context<LendStable>, amount: u64) -> Result<()> {
    require!(amount > 0, ShortsError::AmountTooSmall);
    require!(!ctx.accounts.pool.lending_paused, ShortsError::Paused);
    let clock = Clock::get()?;
    let now = clock.unix_timestamp;
    let h = hylo::load_in(&ctx.accounts.hylo_state, &ctx.accounts.oracle, &ctx.accounts.usdc_oracle, ctx.accounts.pool.stable_mint, ctx.accounts.xasset_mint.supply, &clock)?;
    let params = ctx.accounts.pool.params;
    require_harvested(&ctx.accounts.pool, &ctx.accounts.hylo_state)?;
    // The book's interest up to now, so the claim is priced with it (research/01 §102).
    crate::interest::accrue(&mut ctx.accounts.pool, &mut ctx.accounts.short, &h, now)?;

    let short = &mut ctx.accounts.short;
    require!(!short.closing, ShortsError::DoorShut);
    let v = short_view(short.reserve, short.debt, &h);
    refresh_short(short, &v, &params, now);

    // Hylo's mint fee at the book's ratio before this money (fees.rs, research/01 §92), to the
    // protocol. The lender takes on xAsset exposure, so pays the upper-bound NAV, as a Hylo mint does.
    let fee_e5 = crate::fees::usdc_lend_fee(v.lev_e4, &params).ok_or(ShortsError::DoorShut)?;
    let price = h.nav_hi.max(1);
    // Up to the buy trigger only: USDC never moves the book inside the neutral range (research/01 §173).
    let want = debt_room(&v, &h, params.buy_trigger_lev_e4 as i128, price);
    let (net, _) = crate::fees::take_fee_e5(amount, fee_e5);
    let mut x = (net as u128 * E9 / price).min(want);
    // What the lender pays: the xAsset's value plus the fee on the whole, no more than `amount`.
    let total = |x: u128| -> u128 {
        let cost = ceil_div(x * price, E9);
        cost + ceil_div(cost * fee_e5 as u128, (FEE_SCALE - fee_e5) as u128)
    };
    while x > 0 && total(x) > amount as u128 {
        x -= 1;
    }
    require!(x > 0, ShortsError::DoorShut);
    let cost = u64::try_from(ceil_div(x * price, E9)).map_err(|_| ShortsError::Math)?;
    let fee = u64::try_from(total(x)).map_err(|_| ShortsError::Math)? - cost;
    let x = u64::try_from(x).map_err(|_| ShortsError::Math)?;
    vest_if_due(&mut ctx.accounts.pool, h.nav_hi, clock.epoch);
    let claim = claim_for(&ctx.accounts.pool, x, h.nav_lo)?;

    pay_into_vault(
        ctx.accounts.owner.to_account_info(),
        ctx.accounts.owner_stable.to_account_info(),
        ctx.accounts.stable_vault.to_account_info(),
        cost + fee,
    )?;
    crate::fees::book_protocol(&mut ctx.accounts.pool, fee)?;

    let short = &mut ctx.accounts.short;
    short.debt = short.debt.checked_add(x).ok_or(ShortsError::Math)?;
    short.reserve = short.reserve.checked_add(cost).ok_or(ShortsError::Math)?;
    let after = short_view(short.reserve, short.debt, &h);
    refresh_short(short, &after, &params, now);

    let lender = &mut ctx.accounts.lender;
    lender.pool = ctx.accounts.pool.key();
    lender.owner = ctx.accounts.owner.key();
    lender.amount = lender.amount.checked_add(claim).ok_or(ShortsError::Math)?;
    lender.bump = ctx.bumps.lender;
    let pool = &mut ctx.accounts.pool;
    pool.debt = pool.debt.checked_add(x).ok_or(ShortsError::Math)?;
    pool.lent = pool.lent.checked_add(claim).ok_or(ShortsError::Math)?;
    pool.reserve = pool.reserve.checked_add(cost).ok_or(ShortsError::Math)?;
    msg!("XS lend_stable xasset={} stable={} fee={} fee_e5={} price_e9={} lent={} idle={}", x, cost, fee, fee_e5, price, pool.lent, pool.idle);
    Ok(())
}

#[derive(Accounts)]
pub struct WithdrawStable<'info> {
    pub owner: Signer<'info>,
    #[account(mut)]
    pub pool: Box<Account<'info, Pool>>,
    #[account(
        mut,
        seeds = [LENDER_SEED, pool.key().as_ref(), owner.key().as_ref()],
        bump = lender.bump
    )]
    pub lender: Box<Account<'info, Lender>>,
    /// The pool's live book: its debt is cut by what this lender takes out.
    #[account(mut, has_one = pool, address = pool.book)]
    pub short: Box<Account<'info, Short>>,
    /// CHECK: the pool's vault authority.
    #[account(seeds = [VAULT_AUTH_SEED, pool.key().as_ref()], bump = pool.vault_auth_bump)]
    pub vault_auth: UncheckedAccount<'info>,
    #[account(mut, token::mint = pool.stable_mint, token::authority = owner)]
    pub owner_stable: Box<Account<'info, TokenAccount>>,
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
}

/// Give up `amount` of yxSOL for USDC from the book's reserve, the mirror of redeeming hyUSD for
/// collateral on Hylo (research/01 §92, 12 §8). Open only while the book is over its target, and
/// only down to the target, as Hylo redeems hyUSD into a pool only under 150% and never past it.
/// The claim is valued as a withdrawal is (`exit_e12`); the book owes that much less xAsset and pays
/// its value at the lower NAV, as a Hylo redemption prices it. No xAsset moves and no idle is
/// spent. The fee, the Earn Pool's 0.1% plus Hylo's redeem curve (0% far over target, 0.2% at
/// it), is the protocol's.
pub fn handle_withdraw_stable(ctx: Context<WithdrawStable>, amount: u64) -> Result<()> {
    require!(amount > 0 && amount <= ctx.accounts.lender.amount, ShortsError::AmountTooSmall);
    require_harvested(&ctx.accounts.pool, &ctx.accounts.hylo_state)?;
    let clock = Clock::get()?;
    let now = clock.unix_timestamp;
    let h = hylo::load_in(&ctx.accounts.hylo_state, &ctx.accounts.oracle, &ctx.accounts.usdc_oracle, ctx.accounts.pool.stable_mint, ctx.accounts.xasset_mint.supply, &clock)?;
    let params = ctx.accounts.pool.params;
    // The book's interest up to now, before the vest and the claim's value (research/01 §102).
    crate::interest::accrue(&mut ctx.accounts.pool, &mut ctx.accounts.short, &h, now)?;
    vest_if_due(&mut ctx.accounts.pool, h.nav_hi, clock.epoch);
    let x = u64::try_from(amount as u128 * exit_e12(&ctx.accounts.pool, h.nav_hi) / E12).map_err(|_| ShortsError::Math)?;
    require!(x > 0, ShortsError::AmountTooSmall);
    // Inside the neutral range only SOL's price and rxSOL trades move the book (owner, research/01 §176):
    // this exit takes the book down only to its sell trigger. Further, to the target, only when the claim
    // can't leave as xAsset (idle short or the day's allowance spent), the one way left to pay the lender.
    let floor_e4 = if xasset_can_leave(&ctx.accounts.pool, x, h.nav_hi, now) { params.sell_trigger_lev_e4 } else { params.target_lev_e4 };

    let short = &mut ctx.accounts.short;
    require!(!short.closing, ShortsError::DoorShut);
    let v = short_view(short.reserve, short.debt, &h);
    refresh_short(short, &v, &params, now);
    let mut fee_e5 = crate::fees::usdc_exit_fee(v.lev_e4).ok_or(ShortsError::DoorShut)?;
    let room = debt_cut_room(&v, &h, floor_e4 as i128, h.nav_lo.max(1)).min(short.debt as u128);
    require!(x as u128 <= room, ShortsError::DoorShut);
    // An exit that leaves the book still over its sell trigger is a fill of the sell route: the
    // lender gives up xAsset the book owes and is paid in its USDC (owner, research/01 §107). It
    // gets that route's own bid at the leverage it leaves the book at and pays no fee, so lenders
    // fill the route first and nobody has to find xAsset on the market. Like every rebalance it
    // settles at NAV for the book, and the bid's distance from NAV is the remaining lenders' gain
    // or loss. Under the trigger it is the plain exit: the lower NAV less the fee.
    let left_at = lev_after(&v, &h, -(x as i128));
    let routed = short.banded && !short.trim && left_at > params.sell_trigger_lev_e4 as u128;
    let (price, bps) = if routed {
        fee_e5 = 0;
        let rp = route_price_at(SIDE_SELL, short, left_at, &h, &params);
        (rp.own.max(1), rp.bps)
    } else {
        (h.nav_lo.max(1), 0)
    };
    let value = u64::try_from(x as u128 * price / E9).map_err(|_| ShortsError::Math)?;
    require!(value <= spendable(short.reserve), ShortsError::DoorShut);
    let (paid, fee) = if routed { (value, 0) } else { take_fee(value, fee_e5)? };
    // Debt the book is rid of: the claim's xAsset at the plain exit, or what the USDC it paid is
    // worth at NAV when the exit filled the route.
    let repaid = if routed { (nav_debt(value as u128, h.nav_mid, false).min(short.debt as u128)) as u64 } else { x };

    pay_from_vault(
        ctx.accounts.pool.key(),
        ctx.accounts.pool.vault_auth_bump,
        ctx.accounts.vault_auth.to_account_info(),
        ctx.accounts.stable_vault.to_account_info(),
        ctx.accounts.owner_stable.to_account_info(),
        paid,
    )?;

    let short = &mut ctx.accounts.short;
    short.debt -= repaid;
    short.reserve -= value;
    let after = short_view(short.reserve, short.debt, &h);
    refresh_short(short, &after, &params, now);
    let lev_now = after.lev_e4.min(99_999_999);
    ctx.accounts.lender.amount -= amount;
    let pool = &mut ctx.accounts.pool;
    pool.lent -= amount;
    pool.debt = pool.debt.checked_sub(repaid).ok_or(ShortsError::Math)?;
    pool.reserve = pool.reserve.checked_sub(value).ok_or(ShortsError::Math)?;
    crate::fees::book_protocol(pool, fee)?;
    msg!("XS withdraw_stable amount={} xasset={} stable={} received={} fee={} fee_e5={} lev_e4={} lent={} bps={} repaid={}", amount, x, value, paid, fee, fee_e5, lev_now, pool.lent, bps, repaid);
    Ok(())
}

#[derive(Accounts)]
pub struct ConvertHarvest<'info> {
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

/// Turns the lenders' pot of USDC into xAsset with no trade and no route, as Hylo turns its yield
/// into newly minted hyUSD against collateral that stays where it is (research/01 §86, 12 §7).
/// The book takes the USDC into its reserve and owes the pool the same value of xAsset, at the
/// upper-bound NAV, as a Hylo mint prices it. No token moves, because the USDC is already in the
/// pool. No claim is added, so every lender's claim is worth more. It does not wait for the buy
/// route: it runs whenever the book is not stressed (closing, trimming, or at the sell route's
/// edge), and never levers the book past that edge, as Hylo charges nothing under 135%.
/// Anyone may call it.
pub fn handle_convert_harvest(ctx: Context<ConvertHarvest>) -> Result<()> {
    let clock = Clock::get()?;
    let now = clock.unix_timestamp;
    let h = hylo::load_in(&ctx.accounts.hylo_state, &ctx.accounts.oracle, &ctx.accounts.usdc_oracle, ctx.accounts.pool.stable_mint, ctx.accounts.xasset_mint.supply, &clock)?;
    let params = ctx.accounts.pool.params;
    let pot = ctx.accounts.pool.harvest_hyusd;
    require!(pot > 0, ShortsError::NothingToFill);

    let short = &mut ctx.accounts.short;
    require!(!short.closing, ShortsError::RouteClosed);
    let v = short_view(short.reserve, short.debt, &h);
    refresh_short(short, &v, &params, now);
    require!(!short.trim && short.route_side != SIDE_SELL, ShortsError::RouteClosed);

    let price = h.nav_hi.max(1);
    let want = debt_room(&v, &h, pot_cap_e4(&params), price);
    let mut x = (pot as u128 * E9 / price).min(want);
    if x > 0 && ceil_div(x * price, E9) > pot as u128 {
        x -= 1;
    }
    require!(x > 0, ShortsError::NothingToFill);
    let cost = u64::try_from(ceil_div(x * price, E9)).map_err(|_| ShortsError::Math)?;
    let x = u64::try_from(x).map_err(|_| ShortsError::Math)?;

    short.debt = short.debt.checked_add(x).ok_or(ShortsError::Math)?;
    short.reserve = short.reserve.checked_add(cost).ok_or(ShortsError::Math)?;
    let after = short_view(short.reserve, short.debt, &h);
    refresh_short(short, &after, &params, now);
    let id = short.id;
    let pool = &mut ctx.accounts.pool;
    pool.debt = pool.debt.checked_add(x).ok_or(ShortsError::Math)?;
    pool.reserve = pool.reserve.checked_add(cost).ok_or(ShortsError::Math)?;
    pool.harvest_hyusd -= cost;
    pool.harvested_xasset = pool.harvested_xasset.checked_add(x).ok_or(ShortsError::Math)?;
    msg!(
        "XS convert_harvest id={} xasset={} stable={} price_e9={} pot={} lent={} assets={}",
        id, x, cost, price, pool.harvest_hyusd, pool.lent, assets(pool)
    );
    Ok(())
}

#[derive(Accounts)]
pub struct SettleEpoch<'info> {
    #[account(mut)]
    pub pool: Box<Account<'info, Pool>>,
    /// CHECK: Hylo's state account, checked in `hylo::load`. Prices the lenders' unconverted pot.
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

/// Vests the epoch's yield into yxSOL (`vest_if_due`), open to anyone, as Hylo's harvest is a
/// permissionless crank. The keeper runs it after `poke`, which charges the book's interest first.
pub fn handle_settle_epoch(ctx: Context<SettleEpoch>) -> Result<()> {
    let epoch = Clock::get()?.epoch;
    require!(ctx.accounts.pool.lent > 0 && epoch > ctx.accounts.pool.vest_epoch, ShortsError::AlreadyVested);
    let (_, nav_hi) = pot_navs(&ctx.accounts.pool, &ctx.accounts.hylo_state, &ctx.accounts.oracle, &ctx.accounts.usdc_oracle, ctx.accounts.xasset_mint.supply)?;
    vest_if_due(&mut ctx.accounts.pool, nav_hi, epoch);
    Ok(())
}
