//! What the pool's admin can set. Nothing here takes tokens out of the pool, and nothing here
//! can stop a short from closing or a lender from withdrawing. The admin may choose to cover a
//! lenders' loss (`cover_loss`, research/01 §82); nothing ever makes it.

use anchor_lang::prelude::*;
use anchor_spl::token::{Mint, Token, TokenAccount};

use super::pay_into_vault;
use crate::constants::USDC_USD_PRICE;
use crate::error::ShortsError;
use crate::state::*;

#[derive(Accounts)]
pub struct AdminOnly<'info> {
    pub admin: Signer<'info>,
    #[account(mut, has_one = admin @ ShortsError::NotAdmin)]
    pub pool: Box<Account<'info, Pool>>,
}

/// The leverage ladder and the route prices. Open routes are re-priced from the
/// new numbers the next time anyone touches them.
pub fn handle_set_params(ctx: Context<AdminOnly>, params: Params) -> Result<()> {
    require!(params.is_valid(), ShortsError::BadParams);
    ctx.accounts.pool.params = params;
    msg!(
        "XS set_params target_e4={} sell_e4={} buy_e4={} outer_e4={} sell_start={} sell_end={} buy_start={} buy_end={} knee_e3={} knee_bps={}",
        params.target_lev_e4,
        params.sell_trigger_lev_e4,
        params.buy_trigger_lev_e4,
        params.sell_outer_lev_e4,
        params.sell_start_bps,
        params.sell_end_bps,
        params.buy_start_bps,
        params.buy_end_bps,
        params.sell_knee_lev_e3,
        params.sell_knee_bps
    );
    Ok(())
}

/// How Hylo's swap may be used, the two pause switches, and the cap.
pub fn handle_set_controls(
    ctx: Context<AdminOnly>,
    hylo_mode: u8,
    shorts_paused: bool,
    lending_paused: bool,
    reserve_cap: u64,
) -> Result<()> {
    require!(hylo_mode <= HYLO_FIRST, ShortsError::BadParams);
    let pool = &mut ctx.accounts.pool;
    pool.hylo_mode = hylo_mode;
    pool.shorts_paused = shorts_paused;
    pool.lending_paused = lending_paused;
    pool.reserve_cap = reserve_cap;
    msg!(
        "XS set_controls hylo_mode={} shorts_paused={} lending_paused={} reserve_cap={}",
        hylo_mode,
        shorts_paused as u8,
        lending_paused as u8,
        reserve_cap
    );
    Ok(())
}

/// The daily allowance for yxSOL leaving as xAsset, in USDC value (research/01 §103). 0 = no cap.
pub fn handle_set_redeem_cap(ctx: Context<AdminOnly>, cap: u64) -> Result<()> {
    ctx.accounts.pool.redeem_cap = cap;
    msg!("XS set_redeem_cap cap={}", cap);
    Ok(())
}

/// The live book is charged on the old curve up to this second; the new curve applies from here
/// (interest.rs). With no live book, `book` is the pool itself and nothing is charged.
#[derive(Accounts)]
pub struct SetBorrowRate<'info> {
    pub admin: Signer<'info>,
    #[account(mut, has_one = admin @ ShortsError::NotAdmin)]
    pub pool: Box<Account<'info, Pool>>,
    /// CHECK: the pool's live book, or the pool itself when it has none. `accrue_book` checks it.
    #[account(mut)]
    pub book: UncheckedAccount<'info>,
    /// CHECK: Hylo's state account, checked in `hylo::load` when there is a book.
    #[account(address = pool.hylo_state)]
    pub hylo_state: UncheckedAccount<'info>,
    /// CHECK: the price account Hylo reads, checked in `hylo::load` when there is a book.
    #[account(address = pool.oracle)]
    pub oracle: UncheckedAccount<'info>,
    /// CHECK: Pyth's USDC/USD price account, checked in `hylo::usdc_price`.
    #[account(address = USDC_USD_PRICE)]
    pub usdc_oracle: UncheckedAccount<'info>,
    #[account(address = pool.xasset_mint)]
    pub xasset_mint: Box<Account<'info, Mint>>,
}

/// The borrow rate's curve (interest.rs, research/01 §52): a base and the multiplier's ceiling,
/// in bps. The book is charged on the old curve up to this call; the new one applies from here.
pub fn handle_set_borrow_rate(ctx: Context<SetBorrowRate>, base_bps: u32, mult_bps: u32) -> Result<()> {
    require!(crate::interest::valid_rate(base_bps, mult_bps), ShortsError::BadParams);
    {
        let a = &ctx.accounts;
        let (pool_key, book, hs, or, uo, supply) = (
            a.pool.key(),
            a.book.to_account_info(),
            a.hylo_state.to_account_info(),
            a.oracle.to_account_info(),
            a.usdc_oracle.to_account_info(),
            a.xasset_mint.supply,
        );
        crate::interest::accrue_book(&mut ctx.accounts.pool, pool_key, &book, &hs, &or, &uo, supply, &Clock::get()?)?;
    }
    let pool = &mut ctx.accounts.pool;
    pool.rate_base_bps = base_bps;
    pool.rate_mult_bps = mult_bps;
    pool.rate_spare = [0; 2];
    msg!("XS set_borrow_rate base_bps={} mult_bps={}", base_bps, mult_bps);
    Ok(())
}

/// Names the next admin. Nothing changes until that wallet signs `accept_admin`,
/// so a mistyped address can't lock the pool. The default address cancels.
pub fn handle_propose_admin(ctx: Context<AdminOnly>, new_admin: Pubkey) -> Result<()> {
    ctx.accounts.pool.pending_admin = new_admin;
    msg!("XS propose_admin new={}", new_admin);
    Ok(())
}

#[derive(Accounts)]
pub struct AcceptAdmin<'info> {
    pub new_admin: Signer<'info>,
    #[account(mut)]
    pub pool: Box<Account<'info, Pool>>,
}

pub fn handle_accept_admin(ctx: Context<AcceptAdmin>) -> Result<()> {
    let pool = &mut ctx.accounts.pool;
    require!(
        pool.pending_admin != Pubkey::default() && pool.pending_admin == ctx.accounts.new_admin.key(),
        ShortsError::NotAdmin
    );
    pool.admin = pool.pending_admin;
    pool.pending_admin = Pubkey::default();
    msg!("XS accept_admin admin={}", pool.admin);
    Ok(())
}

/// The admin chooses to help lenders with a loss, such as debt a wiped short left (`write_off`).
/// `amount` of USDC moves from the protocol's kept fees into the lenders' harvest, where it becomes
/// xAsset for them like any harvest and vests at the epoch's end. Only the admin can call it, and
/// nothing calls it on its own: covering a loss is the protocol's choice, never an obligation
/// (research/01 §82). There is no automatic backstop.
pub fn handle_cover_loss(ctx: Context<AdminOnly>, amount: u64) -> Result<()> {
    let pool = &mut ctx.accounts.pool;
    require!(amount > 0 && pool.lent > 0, ShortsError::BadParams);
    // A backstop left by an older build counts as kept fees.
    let have = pool.fee_hyusd.checked_add(pool.backstop_hyusd).ok_or(ShortsError::Math)?;
    require!(amount <= have, ShortsError::CoverTooLarge);
    pool.fee_hyusd = have - amount;
    pool.backstop_hyusd = 0;
    pool.covered_hyusd = pool.covered_hyusd.checked_add(amount).ok_or(ShortsError::Math)?;
    pool.harvest_hyusd = pool.harvest_hyusd.checked_add(amount).ok_or(ShortsError::Math)?;
    msg!("XS cover_loss from=fees amount={} harvest={} fees_left={} covered={} bad_debt={}", amount, pool.harvest_hyusd, pool.fee_hyusd, pool.covered_hyusd, pool.bad_debt);
    Ok(())
}

#[derive(Accounts)]
pub struct CoverLossDeposit<'info> {
    pub admin: Signer<'info>,
    #[account(mut, has_one = admin @ ShortsError::NotAdmin)]
    pub pool: Box<Account<'info, Pool>>,
    #[account(mut, token::mint = pool.stable_mint, token::authority = admin)]
    pub admin_stable: Box<Account<'info, TokenAccount>>,
    #[account(mut, address = pool.stable_vault)]
    pub stable_vault: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
}

/// The same choice, paid with new USDC from the admin's wallet into the lenders' harvest.
pub fn handle_cover_loss_deposit(ctx: Context<CoverLossDeposit>, amount: u64) -> Result<()> {
    require!(amount > 0 && ctx.accounts.pool.lent > 0, ShortsError::BadParams);
    pay_into_vault(
        ctx.accounts.admin.to_account_info(),
        ctx.accounts.admin_stable.to_account_info(),
        ctx.accounts.stable_vault.to_account_info(),
        amount,
    )?;
    let pool = &mut ctx.accounts.pool;
    pool.covered_hyusd = pool.covered_hyusd.checked_add(amount).ok_or(ShortsError::Math)?;
    pool.harvest_hyusd = pool.harvest_hyusd.checked_add(amount).ok_or(ShortsError::Math)?;
    msg!("XS cover_loss from=wallet amount={} harvest={} fees_left={} covered={} bad_debt={}", amount, pool.harvest_hyusd, pool.fee_hyusd, pool.covered_hyusd, pool.bad_debt);
    Ok(())
}
