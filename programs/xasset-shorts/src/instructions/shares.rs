//! rxSOL: shares of the pool's book (research/01 §36, §45, §46), and a marketplace for them.
//!
//! The book works the way Hylo's xSOL does. The first deposit gets one share per hyUSD. After that:
//!   add        anyone pays hyUSD into the book and gets shares at its value (reserve minus debt at
//!              NAV), less only the opening fee. The book's leverage falls by the new money's size
//!              over the book's, and nothing trades unless that takes it under the buy trigger.
//!   take out   a holder takes shares out at once, at the book's value, less only the closing fee.
//!              The book's leverage rises, and nothing trades unless that takes it over the sell trigger.
//!   Out of band: a trade that pushes the book past a band edge pays the route's last price on the
//!              debt it pushed past (beyond what was already past). The routes bring the book back
//!              to that edge; while it is banded they settle at NAV and the spread is the lenders'
//!              (research/01 §35), so the charge is theirs. An instant sale may not leave the book over
//!              the sell route's outer bound: a bigger seller sells in parts.
//!   list       a holder offers shares at a price; they leave the holder's stake while listed.
//!   buy        anyone buys listed shares, paying the seller directly. Nothing in the pool moves.
//!   cancel     the seller takes the unsold shares back.
//!
//! The out-of-band charge is the only way these touch the lenders: the routes' rebalances settle
//! against them, so the spread a holder's own trade causes is paid to them up front. The first
//! deposit pays the same charge (shorts.rs, research/01 §95).

use anchor_lang::prelude::*;
use anchor_lang::AccountsClose;
use anchor_spl::token::{self, Mint, Token, TokenAccount, Transfer};

use super::earn::pull_hyusd;
use super::{pay_from_vault, pay_into_vault};
use crate::constants::*;
use crate::error::ShortsError;
use crate::hylo::{self, ceil_div, HyloView};
use crate::math::{refresh_short, short_view, ShortView};
use crate::state::*;

/// Debt, valued at NAV, that puts `equity` at leverage `lev_e4` on SOL: equity × lev / L.
fn debt_at(equity: u128, lev_e4: u32, h: &HyloView) -> u128 {
    equity * lev_e4 as u128 / h.lev_e4.max(1)
}

/// Where the out-of-band charge goes: the lenders while the book is banded (its routes settle at
/// NAV against them), otherwise it stays in the book, whose own route trades pay the spread.
fn book_charge(pool: &mut Pool, banded: bool, charge: u64) -> Result<u64> {
    if banded && charge > 0 {
        crate::fees::book_lenders(pool, charge)?;
        return Ok(charge);
    }
    Ok(0)
}

fn equity_of(v: &ShortView) -> Result<u128> {
    require!(v.equity > 0, ShortsError::ShortClosing);
    Ok(v.equity as u128)
}

/// The book's value with its debt priced at one edge of the oracle's confidence band, as Hylo
/// prices a mint at the upper bound and a redemption at the lower (research/01 §49). A buy uses
/// the lower xAsset NAV (the debt looks smallest, so rxSOL costs most); a sale uses the upper
/// (the debt looks largest, so rxSOL pays least). Neither side can gain from the band's width.
fn equity_at(reserve: u64, debt: u64, nav: u128, round_up_debt: bool) -> Result<u128> {
    let d = debt as u128 * nav;
    let d = if round_up_debt { crate::hylo::ceil_div(d, E9) } else { d / E9 };
    let e = (reserve as u128).checked_sub(d).ok_or(ShortsError::ShortClosing)?;
    require!(e > 0, ShortsError::ShortClosing);
    Ok(e)
}

#[derive(Accounts)]
pub struct AddToShort<'info> {
    #[account(mut)]
    pub holder: Signer<'info>,
    #[account(mut)]
    pub pool: Box<Account<'info, Pool>>,
    /// Only the pool's live book takes new money (research/01 §45).
    #[account(mut, has_one = pool, constraint = short.key() == pool.book @ ShortsError::NotTheBook)]
    pub short: Box<Account<'info, Short>>,
    #[account(
        init_if_needed,
        payer = holder,
        space = 8 + Stake::INIT_SPACE,
        seeds = [STAKE_SEED, short.key().as_ref(), holder.key().as_ref()],
        bump
    )]
    pub stake: Box<Account<'info, Stake>>,
    #[account(mut, token::mint = pool.stable_mint, token::authority = holder)]
    pub holder_stable: Box<Account<'info, TokenAccount>>,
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

/// Buys new shares of a short with `amount` hyUSD, at its value less the entry fee.
pub fn handle_add_to_short(ctx: Context<AddToShort>, amount: u64) -> Result<()> {
    require!(amount >= MIN_SHORT_DEPOSIT, ShortsError::AmountTooSmall);
    let (paused, cap, held) = (ctx.accounts.pool.shorts_paused, ctx.accounts.pool.reserve_cap, ctx.accounts.pool.reserve);
    require!(!paused, ShortsError::Paused);
    require!(cap == 0 || held.checked_add(amount).ok_or(ShortsError::Math)? <= cap, ShortsError::CapReached);
    require!(!ctx.accounts.short.closing, ShortsError::ShortClosing);
    let clock = Clock::get()?;
    let now = clock.unix_timestamp;
    let h = hylo::load_in(&ctx.accounts.hylo_state, &ctx.accounts.oracle, &ctx.accounts.usdc_oracle, ctx.accounts.pool.stable_mint, ctx.accounts.xasset_mint.supply, &clock)?;
    let params = ctx.accounts.pool.params;

    // The protocol's opening fee, and the lenders' while xAsset is scarce (fees.rs), come off first.
    // The borrow rate up to now is the book's holders' before this money joins (interest.rs).
    crate::interest::accrue(&mut ctx.accounts.pool, &mut ctx.accounts.short, &h, now)?;
    let (protocol_fee, lender_fee) = crate::fees::open_fees(&ctx.accounts.pool, amount);
    let net = amount - protocol_fee - lender_fee;
    let short = &ctx.accounts.short;
    let v = short_view(short.reserve, short.debt, &h);
    let equity = equity_of(&v)?;
    // Out of band: the debt this money leaves the book short of at the buy trigger, beyond what it
    // already lacked, is sold on the buy route at its last price. That spread is this money's.
    let edge = params.buy_trigger_lev_e4;
    let lack_before = debt_at(equity, edge, &h).saturating_sub(v.debt_value);
    let lack_after = debt_at(equity + net as u128, edge, &h).saturating_sub(v.debt_value);
    let fee = ((lack_after - lack_before.min(lack_after)) * params.buy_end_bps.unsigned_abs() as u128 / E4).min(net as u128 / 2);
    // rxSOL is minted at the book's value at the lower NAV bound: never more than the dollars paid in.
    let equity_buy = equity_at(short.reserve, short.debt, h.nav_lo, false)?;
    let shares = u64::try_from((net as u128 - fee) * short.shares as u128 / equity_buy).map_err(|_| ShortsError::Math)?;
    require!(shares > 0, ShortsError::AmountTooSmall);
    let banded = short.banded;

    pay_into_vault(
        ctx.accounts.holder.to_account_info(),
        ctx.accounts.holder_stable.to_account_info(),
        ctx.accounts.stable_vault.to_account_info(),
        amount,
    )?;
    let short_key = ctx.accounts.short.key();
    let stake = &mut ctx.accounts.stake;
    if stake.short == Pubkey::default() {
        stake.short = short_key;
        stake.holder = ctx.accounts.holder.key();
        stake.bump = ctx.bumps.stake;
    }
    stake.shares = stake.shares.checked_add(shares).ok_or(ShortsError::Math)?;
    stake.paid = stake.paid.checked_add(amount).ok_or(ShortsError::Math)?;

    // The charge goes to the lenders while the book is banded; otherwise it stays in the book.
    let to_lenders = book_charge(&mut ctx.accounts.pool, banded, fee as u64)?;
    let into_book = net - to_lenders;
    let short = &mut ctx.accounts.short;
    short.reserve = short.reserve.checked_add(into_book).ok_or(ShortsError::Math)?;
    short.deposited = short.deposited.checked_add(amount).ok_or(ShortsError::Math)?;
    short.shares = short.shares.checked_add(shares).ok_or(ShortsError::Math)?;
    // No reset to the target: the book's leverage floats, as xSOL's does (research/01 §46).
    let after = short_view(short.reserve, short.debt, &h);
    refresh_short(short, &after, &params, now);
    let pool = &mut ctx.accounts.pool;
    pool.reserve = pool.reserve.checked_add(into_book).ok_or(ShortsError::Math)?;
    crate::fees::book_protocol(pool, protocol_fee)?;
    crate::fees::book_lenders(pool, lender_fee)?;
    msg!(
        "XS add id={} holder={} amount={} fee={} protocol_fee={} lender_fee={} shares={} total_shares={} value_e9={}",
        short.id,
        ctx.accounts.holder.key(),
        amount,
        fee,
        protocol_fee,
        lender_fee,
        shares,
        short.shares,
        equity * E9 / (short.shares - shares).max(1) as u128
    );
    Ok(())
}

#[derive(Accounts)]
pub struct TakeOut<'info> {
    #[account(mut)]
    pub holder: Signer<'info>,
    #[account(mut)]
    pub pool: Box<Account<'info, Pool>>,
    #[account(mut, has_one = pool)]
    pub short: Box<Account<'info, Short>>,
    #[account(mut, seeds = [STAKE_SEED, short.key().as_ref(), holder.key().as_ref()], bump = stake.bump)]
    pub stake: Box<Account<'info, Stake>>,
    /// CHECK: the pool's vault authority. Writable so the payout can withdraw sHYUSD in its name.
    #[account(mut, seeds = [VAULT_AUTH_SEED, pool.key().as_ref()], bump = pool.vault_auth_bump)]
    pub vault_auth: UncheckedAccount<'info>,
    #[account(mut, token::mint = pool.stable_mint)]
    pub holder_stable: Box<Account<'info, TokenAccount>>,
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
    // Hylo's 14 user_withdraw accounts, when the payout is larger than the hyUSD in the vault.
}

/// Takes `shares` out of the short at once, at its value less the exit fee, paid in hyUSD.
/// The Earn Pool's withdrawal cost, if the payout needs sHYUSD sold, comes off the payout too.
pub fn handle_take_out(ctx: Context<TakeOut>, shares: u64) -> Result<()> {
    require!(shares > 0 && shares <= ctx.accounts.stake.shares, ShortsError::NotEnoughShares);
    require!(shares < ctx.accounts.short.shares, ShortsError::UseClose);
    // A closing book may still be taken out of once its debt is all bought back: what is left
    // is its holders' (research/01 §45). While it still owes, the sell route has the reserve.
    require!(!ctx.accounts.short.closing || ctx.accounts.short.debt == 0, ShortsError::ShortClosing);
    let clock = Clock::get()?;
    let now = clock.unix_timestamp;
    let h = hylo::load_in(&ctx.accounts.hylo_state, &ctx.accounts.oracle, &ctx.accounts.usdc_oracle, ctx.accounts.pool.stable_mint, ctx.accounts.xasset_mint.supply, &clock)?;
    let params = ctx.accounts.pool.params;
    // The seller pays the borrow rate up to now (interest.rs).
    crate::interest::accrue(&mut ctx.accounts.pool, &mut ctx.accounts.short, &h, now)?;

    let short = &ctx.accounts.short;
    let v = short_view(short.reserve, short.debt, &h);
    let equity = equity_of(&v)?;
    // rxSOL is burned at the book's value at the upper NAV bound: never more than its dollars out.
    let equity_sell = equity_at(short.reserve, short.debt, h.nav_hi, true)?.min(equity);
    let value = equity_sell * shares as u128 / short.shares as u128;
    // What is left has the same debt and less equity, so the book's leverage rises (research/01 §46).
    // An instant sale may not leave it over the sell route's outer bound: sell in parts.
    let left = equity - value;
    require!(
        v.debt_value == 0 || v.debt_value * h.lev_e4.max(1) <= left * params.sell_outer_lev_e4 as u128,
        ShortsError::SellInParts
    );
    // Out of band: the debt this sale leaves over the sell trigger, beyond what was already over it,
    // is bought back on the sell route at its last price. That spread is this sale's.
    let edge = params.sell_trigger_lev_e4;
    let over_before = v.debt_value.saturating_sub(debt_at(equity, edge, &h));
    let over_after = v.debt_value.saturating_sub(debt_at(left, edge, &h));
    let fee = ((over_after - over_before.min(over_after)) * params.sell_end_bps.max(0) as u128 / E4).min(value / 2);
    let banded = short.banded;
    let gross = u64::try_from(value - fee).map_err(|_| ShortsError::Math)?;
    require!(gross > 0, ShortsError::AmountTooSmall);
    // The protocol's closing fee (fees.rs) stays in the pool.
    let close_fee = crate::fees::close_fee(&ctx.accounts.pool, gross).min(gross);
    let leaves = gross - close_fee;

    let pool_key = ctx.accounts.pool.key();
    let bump = ctx.accounts.pool.vault_auth_bump;
    let pulled = pull_hyusd(
        pool_key,
        &mut ctx.accounts.pool,
        ctx.accounts.vault_auth.key(),
        &mut ctx.accounts.stable_vault,
        leaves,
        ctx.remaining_accounts,
    )?;
    let cost = pulled.cost.min(leaves);
    let payout = leaves - cost;
    require!(ctx.accounts.stable_vault.amount >= payout, ShortsError::EarnShort);
    pay_from_vault(
        pool_key,
        bump,
        ctx.accounts.vault_auth.to_account_info(),
        ctx.accounts.stable_vault.to_account_info(),
        ctx.accounts.holder_stable.to_account_info(),
        payout,
    )?;
    super::earn::charge_pots(&mut ctx.accounts.pool, pulled.cost - cost)?;

    let stake = &mut ctx.accounts.stake;
    let paid_out = (stake.paid as u128 * shares as u128 / stake.shares as u128) as u64;
    stake.paid -= paid_out;
    stake.shares -= shares;
    let short = &mut ctx.accounts.short;
    let before_shares = short.shares;
    short.deposited -= (short.deposited as u128 * shares as u128 / before_shares as u128) as u64;
    short.shares -= shares;
    // The charge leaves the book for the lenders while it is banded; otherwise it stays in the book.
    let to_lenders = if banded { fee as u64 } else { 0 };
    let out = gross.checked_add(to_lenders).ok_or(ShortsError::Math)?;
    short.reserve = short.reserve.checked_sub(out).ok_or(ShortsError::Math)?;
    // No trim back to the target: the sell route acts only if the book is now over its trigger.
    let after = short_view(short.reserve, short.debt, &h);
    refresh_short(short, &after, &params, now);
    let pool = &mut ctx.accounts.pool;
    pool.reserve = pool.reserve.checked_sub(out).ok_or(ShortsError::Math)?;
    book_charge(pool, banded, to_lenders)?;
    crate::fees::book_protocol(pool, close_fee)?;
    msg!(
        "XS take_out id={} holder={} shares={} value={} fee={} close_fee={} earn_cost={} payout={} paid={} total_shares={}",
        ctx.accounts.short.id,
        ctx.accounts.holder.key(),
        shares,
        value,
        fee,
        close_fee,
        cost,
        payout,
        paid_out,
        ctx.accounts.short.shares
    );
    Ok(())
}

#[derive(Accounts)]
pub struct ListShares<'info> {
    #[account(mut)]
    pub seller: Signer<'info>,
    pub short: Box<Account<'info, Short>>,
    #[account(mut, seeds = [STAKE_SEED, short.key().as_ref(), seller.key().as_ref()], bump = stake.bump)]
    pub stake: Box<Account<'info, Stake>>,
    #[account(
        init_if_needed,
        payer = seller,
        space = 8 + Listing::INIT_SPACE,
        seeds = [LISTING_SEED, short.key().as_ref(), seller.key().as_ref()],
        bump
    )]
    pub listing: Box<Account<'info, Listing>>,
    pub system_program: Program<'info, System>,
}

/// Moves `shares` (0 to only change the price) from the seller's stake into their listing,
/// at `price_e9` hyUSD per share.
pub fn handle_list_shares(ctx: Context<ListShares>, shares: u64, price_e9: u64) -> Result<()> {
    require!(price_e9 > 0, ShortsError::AmountTooSmall);
    require!(!ctx.accounts.short.closing, ShortsError::ShortClosing);
    require!(shares <= ctx.accounts.stake.shares, ShortsError::NotEnoughShares);
    let stake = &mut ctx.accounts.stake;
    let paid = if shares == 0 { 0 } else { (stake.paid as u128 * shares as u128 / stake.shares as u128) as u64 };
    stake.shares -= shares;
    stake.paid -= paid;
    let listing = &mut ctx.accounts.listing;
    if listing.short == Pubkey::default() {
        listing.short = ctx.accounts.short.key();
        listing.seller = ctx.accounts.seller.key();
        listing.bump = ctx.bumps.listing;
    }
    listing.shares = listing.shares.checked_add(shares).ok_or(ShortsError::Math)?;
    require!(listing.shares > 0, ShortsError::NotEnoughShares);
    listing.paid = listing.paid.checked_add(paid).ok_or(ShortsError::Math)?;
    listing.price_e9 = price_e9;
    listing.listed_at = Clock::get()?.unix_timestamp;
    msg!(
        "XS list id={} seller={} shares={} listed={} price_e9={}",
        ctx.accounts.short.id,
        listing.seller,
        shares,
        listing.shares,
        price_e9
    );
    Ok(())
}

#[derive(Accounts)]
pub struct CancelListing<'info> {
    #[account(mut)]
    pub seller: Signer<'info>,
    pub short: Box<Account<'info, Short>>,
    #[account(mut, seeds = [STAKE_SEED, short.key().as_ref(), seller.key().as_ref()], bump = stake.bump)]
    pub stake: Box<Account<'info, Stake>>,
    #[account(
        mut,
        seeds = [LISTING_SEED, short.key().as_ref(), seller.key().as_ref()],
        bump = listing.bump,
        close = seller
    )]
    pub listing: Box<Account<'info, Listing>>,
}

/// Takes the unsold shares back into the seller's stake and closes the listing.
pub fn handle_cancel_listing(ctx: Context<CancelListing>) -> Result<()> {
    let (shares, paid) = (ctx.accounts.listing.shares, ctx.accounts.listing.paid);
    let stake = &mut ctx.accounts.stake;
    stake.shares = stake.shares.checked_add(shares).ok_or(ShortsError::Math)?;
    stake.paid = stake.paid.checked_add(paid).ok_or(ShortsError::Math)?;
    msg!("XS cancel_listing id={} seller={} shares={}", ctx.accounts.short.id, ctx.accounts.seller.key(), shares);
    Ok(())
}

#[derive(Accounts)]
pub struct BuyListed<'info> {
    #[account(mut)]
    pub buyer: Signer<'info>,
    #[account(mut)]
    pub pool: Box<Account<'info, Pool>>,
    #[account(has_one = pool)]
    pub short: Box<Account<'info, Short>>,
    #[account(mut, seeds = [LISTING_SEED, short.key().as_ref(), listing.seller.as_ref()], bump = listing.bump)]
    pub listing: Box<Account<'info, Listing>>,
    /// CHECK: the seller; gets the listing's rent back when it sells out.
    #[account(mut, address = listing.seller)]
    pub seller: UncheckedAccount<'info>,
    #[account(
        init_if_needed,
        payer = buyer,
        space = 8 + Stake::INIT_SPACE,
        seeds = [STAKE_SEED, short.key().as_ref(), buyer.key().as_ref()],
        bump
    )]
    pub buyer_stake: Box<Account<'info, Stake>>,
    #[account(mut, token::mint = pool.stable_mint, token::authority = buyer)]
    pub buyer_stable: Box<Account<'info, TokenAccount>>,
    #[account(mut, token::mint = pool.stable_mint, token::authority = listing.seller)]
    pub seller_stable: Box<Account<'info, TokenAccount>>,
    /// Takes the trade fee (fees.rs).
    #[account(mut, address = pool.stable_vault)]
    pub stable_vault: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

/// Buys up to `shares` from a listing, paying no more than `max_price_e9` a share.
pub fn handle_buy_listed(ctx: Context<BuyListed>, shares: u64, max_price_e9: u64) -> Result<()> {
    require_keys_neq!(ctx.accounts.buyer.key(), ctx.accounts.listing.seller, ShortsError::OwnListing);
    require!(!ctx.accounts.short.closing, ShortsError::ShortClosing);
    let listing = &ctx.accounts.listing;
    require!(listing.price_e9 <= max_price_e9, ShortsError::PriceLimit);
    let shares = shares.min(listing.shares);
    require!(shares > 0, ShortsError::NothingToFill);
    let cost = u64::try_from(ceil_div(shares as u128 * listing.price_e9 as u128, E9)).map_err(|_| ShortsError::Math)?;
    let carried = (listing.paid as u128 * shares as u128 / listing.shares as u128) as u64;
    token::transfer(
        CpiContext::new(
            token::ID,
            Transfer {
                from: ctx.accounts.buyer_stable.to_account_info(),
                to: ctx.accounts.seller_stable.to_account_info(),
                authority: ctx.accounts.buyer.to_account_info(),
            },
        ),
        cost,
    )?;
    // The trade fee: the buyer pays it on top of the price, into the pool, for the protocol.
    let trade_fee = crate::fees::trade_fee(cost);
    pay_into_vault(
        ctx.accounts.buyer.to_account_info(),
        ctx.accounts.buyer_stable.to_account_info(),
        ctx.accounts.stable_vault.to_account_info(),
        trade_fee,
    )?;
    crate::fees::book_protocol(&mut ctx.accounts.pool, trade_fee)?;

    let short_key = ctx.accounts.short.key();
    let stake = &mut ctx.accounts.buyer_stake;
    if stake.short == Pubkey::default() {
        stake.short = short_key;
        stake.holder = ctx.accounts.buyer.key();
        stake.bump = ctx.bumps.buyer_stake;
    }
    stake.shares = stake.shares.checked_add(shares).ok_or(ShortsError::Math)?;
    stake.paid = stake.paid.checked_add(cost + trade_fee).ok_or(ShortsError::Math)?;
    let listing = &mut ctx.accounts.listing;
    listing.shares -= shares;
    listing.paid -= carried;
    let (left, price, seller) = (listing.shares, listing.price_e9, listing.seller);
    msg!(
        "XS buy_listed id={} buyer={} seller={} shares={} cost={} trade_fee={} price_e9={} left={} seller_paid={}",
        ctx.accounts.short.id,
        ctx.accounts.buyer.key(),
        seller,
        shares,
        cost,
        trade_fee,
        price,
        left,
        carried
    );
    if left == 0 {
        ctx.accounts.listing.close(ctx.accounts.seller.to_account_info())?;
    }
    Ok(())
}
