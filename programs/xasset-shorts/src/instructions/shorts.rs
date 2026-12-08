//! Opening and closing a short. Since research/01 §45 each pool has one short, the book,
//! and rxSOL is a share of it: the first deposit opens the book here, every later one adds
//! to it (shares.rs). Opening only takes the deposit: the buy route then lends it xAsset,
//! so nothing is ever sold at market. The book keeps `DEAD_SHARES` that no one owns, so no
//! holder ever holds every share and the whole-short closes below are never open to a holder.
//! A book ends only when it is wiped (`write_off`) or closing; the next deposit opens a new one.

use anchor_lang::prelude::*;
use anchor_spl::token::{Mint, Token, TokenAccount};

use super::earn::{charge_cost, charge_pots, pull_hyusd};
use super::{pay_from_vault, pay_into_vault};
use crate::constants::*;
use crate::error::ShortsError;
use crate::hylo::{self, ceil_div};
use crate::math::{refresh_short, route_price, sell_fill, short_view, sync_route};
use crate::state::*;

#[derive(Accounts)]
#[instruction(id: u64)]
pub struct OpenShort<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,
    #[account(mut)]
    pub pool: Box<Account<'info, Pool>>,
    #[account(
        init,
        payer = owner,
        space = 8 + Short::INIT_SPACE,
        seeds = [SHORT_SEED, pool.key().as_ref(), owner.key().as_ref(), &id.to_le_bytes()],
        bump
    )]
    pub short: Box<Account<'info, Short>>,
    #[account(
        init,
        payer = owner,
        space = 8 + Stake::INIT_SPACE,
        seeds = [STAKE_SEED, short.key().as_ref(), owner.key().as_ref()],
        bump
    )]
    pub stake: Box<Account<'info, Stake>>,
    #[account(mut, token::mint = pool.stable_mint, token::authority = owner)]
    pub owner_stable: Box<Account<'info, TokenAccount>>,
    #[account(mut, address = pool.stable_vault)]
    pub stable_vault: Box<Account<'info, TokenAccount>>,
    /// CHECK: the pool's current book, if it has one (`Pool::book`); checked in the handler.
    /// Pass the pool's own address when there is none.
    pub prev_book: UncheckedAccount<'info>,
    /// CHECK: Hylo's state account, checked in `hylo::load`. Sizes the opening charge.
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

/// Opens the pool's book: the one short every rxSOL holder owns shares of (research/01 §45).
/// Only when the pool has no live book: none yet, or the last one is closing (wiped).
/// Everyone after this adds to the book (`add_to_short`).
pub fn handle_open_short(ctx: Context<OpenShort>, id: u64, amount: u64) -> Result<()> {
    require!(amount >= MIN_SHORT_DEPOSIT, ShortsError::AmountTooSmall);
    require!(id == ctx.accounts.pool.book_count, ShortsError::BookLive);
    let book = ctx.accounts.pool.book;
    if book != Pubkey::default() {
        let prev = &ctx.accounts.prev_book;
        require_keys_eq!(prev.key(), book, ShortsError::NotTheBook);
        require!(*prev.owner == crate::ID, ShortsError::NotTheBook);
        let data = prev.try_borrow_data()?;
        let old = Short::try_deserialize(&mut &data[..])?;
        require!(old.closing, ShortsError::BookLive);
    }
    let (paused, cap, held) = (ctx.accounts.pool.shorts_paused, ctx.accounts.pool.reserve_cap, ctx.accounts.pool.reserve);
    require!(!paused, ShortsError::Paused);
    require!(cap == 0 || held.checked_add(amount).ok_or(ShortsError::Math)? <= cap, ShortsError::CapReached);
    pay_into_vault(
        ctx.accounts.owner.to_account_info(),
        ctx.accounts.owner_stable.to_account_info(),
        ctx.accounts.stable_vault.to_account_info(),
        amount,
    )?;
    let clock = Clock::get()?;
    let now = clock.unix_timestamp;
    let h = hylo::load_in(&ctx.accounts.hylo_state, &ctx.accounts.oracle, &ctx.accounts.usdc_oracle, ctx.accounts.pool.stable_mint, ctx.accounts.xasset_mint.supply, &clock)?;
    let params = ctx.accounts.pool.params;
    // The opening fee (fees.rs): what is left is the short's reserve, one share per hyUSD of it.
    let (protocol_fee, lender_fee) = crate::fees::open_fees(&ctx.accounts.pool, amount);
    let net = amount - protocol_fee - lender_fee;
    // The first money pays what every later buy pays (shares.rs, research/01 §95): the buy route's
    // last price on the debt it leaves the book short of at the buy trigger, to the lenders. The
    // route then levers the book only to that inner edge and settles at NAV against the lenders,
    // as every rebalance does; lenders' USDC (`lend_stable`) takes it on toward the target.
    let lack = net as u128 * params.buy_trigger_lev_e4 as u128 / h.lev_e4.max(1);
    let charge = (lack * params.buy_end_bps.unsigned_abs() as u128 / E4).min(net as u128 / 2) as u64;
    let net = net - charge;
    require!(net > DEAD_SHARES, ShortsError::AmountTooSmall);
    let short = &mut ctx.accounts.short;
    short.pool = ctx.accounts.pool.key();
    short.owner = ctx.accounts.owner.key();
    short.id = id;
    short.reserve = net;
    short.debt = 0;
    short.deposited = amount;
    short.closing = false;
    // No debt yet means no leverage yet: the buy route is open from the first second.
    short.route_side = SIDE_BUY;
    short.route_since = now;
    short.bump = ctx.bumps.short;
    // In the band from its first second (research/01 §95): every route fill is a rebalance,
    // aimed at the inner edge and settled at NAV against the lenders.
    short.banded = true;
    // One share per hyUSD to start; later money buys shares at the short's value (shares.rs).
    short.shares = net;
    short.trim = false;
    let short_key = short.key();
    let stake = &mut ctx.accounts.stake;
    stake.short = short_key;
    stake.holder = ctx.accounts.owner.key();
    // The dead shares stay in the book's count and in no one's stake.
    stake.shares = net - DEAD_SHARES;
    stake.paid = amount;
    stake.bump = ctx.bumps.stake;
    let pool = &mut ctx.accounts.pool;
    pool.book = short_key;
    pool.book_count = pool.book_count.checked_add(1).ok_or(ShortsError::Math)?;
    // The new book's borrow clock starts now (interest.rs).
    pool.accrued_at = now;
    pool.reserve = pool.reserve.checked_add(net).ok_or(ShortsError::Math)?;
    let protocol = crate::fees::book_protocol(pool, protocol_fee)?;
    crate::fees::book_lenders(pool, lender_fee)?;
    crate::fees::book_lenders(pool, charge)?;
    msg!(
        "XS open_short id={} deposit={} reserve={} protocol_fee={} lender_fee={} protocol={} charge={}",
        id, amount, net, protocol_fee, lender_fee, protocol, charge
    );
    Ok(())
}

#[derive(Accounts)]
pub struct RequestClose<'info> {
    /// A holder of every share (the creator, unless they sold or someone else bought in).
    pub owner: Signer<'info>,
    #[account(mut)]
    pub short: Box<Account<'info, Short>>,
    #[account(
        seeds = [STAKE_SEED, short.key().as_ref(), owner.key().as_ref()],
        bump = stake.bump,
        constraint = stake.shares == short.shares @ ShortsError::NotAllShares
    )]
    pub stake: Box<Account<'info, Stake>>,
}

/// Closing opens the sell route for the whole debt. The owner is paid by
/// `settle_close` once the debt is bought back.
pub fn handle_request_close(ctx: Context<RequestClose>) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    let short = &mut ctx.accounts.short;
    short.closing = true;
    // A sell route that is already open keeps its clock; otherwise it starts now.
    let side = if short.debt > 0 { SIDE_SELL } else { SIDE_NONE };
    sync_route(short, side, now);
    msg!("XS request_close id={} debt={}", short.id, short.debt);
    Ok(())
}

#[derive(Accounts)]
pub struct SettleClose<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,
    #[account(mut)]
    pub pool: Box<Account<'info, Pool>>,
    #[account(mut, has_one = pool, close = owner)]
    pub short: Box<Account<'info, Short>>,
    /// The closer's stake: every share of the short. It closes with the short.
    #[account(
        mut,
        seeds = [STAKE_SEED, short.key().as_ref(), owner.key().as_ref()],
        bump = stake.bump,
        constraint = stake.shares == short.shares @ ShortsError::NotAllShares,
        close = owner
    )]
    pub stake: Box<Account<'info, Stake>>,
    /// CHECK: the pool's vault authority. Writable so a payout can withdraw sHYUSD in its name.
    #[account(mut, seeds = [VAULT_AUTH_SEED, pool.key().as_ref()], bump = pool.vault_auth_bump)]
    pub vault_auth: UncheckedAccount<'info>,
    #[account(mut, token::mint = pool.stable_mint)]
    pub owner_stable: Box<Account<'info, TokenAccount>>,
    #[account(mut, address = pool.stable_vault)]
    pub stable_vault: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
    // Hylo's 14 user_withdraw accounts, when the payout is larger than the hyUSD in the vault.
}

pub fn handle_settle_close(ctx: Context<SettleClose>) -> Result<()> {
    require!(ctx.accounts.short.debt == 0, ShortsError::DebtOutstanding);
    // A walked close has already handed its xAsset back through the sell route; scarcity is
    // judged as the pool stands now.
    let was_scarce = crate::fees::scarce(&ctx.accounts.pool);
    let pool_key = ctx.accounts.pool.key();
    let bump = ctx.accounts.pool.vault_auth_bump;
    pay_out_short(
        pool_key,
        bump,
        ctx.accounts.vault_auth.to_account_info(),
        &mut ctx.accounts.stable_vault,
        ctx.accounts.owner_stable.to_account_info(),
        &mut ctx.accounts.pool,
        &ctx.accounts.short,
        ctx.remaining_accounts,
        was_scarce,
    )
}

/// Pays the owner whatever reserve is left and closes the account. The debt is already zero.
/// The Earn withdrawal's cost comes off the payout. Only the last short out, once the pool
/// holds no sHYUSD, may be paid less than that: by the rounding left from the deposits.
fn pay_out_short<'v>(
    pool_key: Pubkey,
    bump: u8,
    vault_auth: AccountInfo<'v>,
    stable_vault: &mut Account<'v, TokenAccount>,
    owner_stable: AccountInfo<'v>,
    pool: &mut Pool,
    short: &Short,
    remaining: &[AccountInfo],
    was_scarce: bool,
) -> Result<()> {
    let (id, owed, deposited) = (short.id, short.reserve, short.deposited);
    let (mut payout, mut cost, mut short_by, mut fee) = (owed, 0, 0, 0);
    if owed > 0 {
        // The closing fee (fees.rs) stays in the pool; only the rest is pulled and paid.
        fee = crate::fees::close_fee_when(was_scarce, owed).min(owed);
        let pulled = pull_hyusd(pool_key, pool, vault_auth.key(), stable_vault, owed - fee, remaining)?;
        cost = pulled.cost.min(owed - fee);
        charge_pots(pool, pulled.cost - cost)?;
        payout = owed - fee - cost;
        if stable_vault.amount < payout {
            require!(pulled.emptied, ShortsError::EarnShort);
            short_by = payout - stable_vault.amount;
            payout = stable_vault.amount;
        }
        if payout > 0 {
            pay_from_vault(pool_key, bump, vault_auth, stable_vault.to_account_info(), owner_stable, payout)?;
        }
        stable_vault.reload()?;
        // The last one out of an emptied pool: book only the fee hyUSD that is really there.
        fee = fee.min(stable_vault.amount);
        pool.reserve = pool.reserve.checked_sub(owed).ok_or(ShortsError::Math)?;
        crate::fees::book_protocol(pool, fee)?;
    }
    msg!(
        "XS settle_close id={} deposited={} payout={} earn_cost={} short_by={} close_fee={}",
        id, deposited, payout, cost, short_by, fee
    );
    Ok(())
}

#[derive(Accounts)]
pub struct CloseNow<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,
    #[account(mut)]
    pub pool: Box<Account<'info, Pool>>,
    #[account(mut, has_one = pool, close = owner)]
    pub short: Box<Account<'info, Short>>,
    /// The closer's stake: every share of the short. It closes with the short.
    #[account(
        mut,
        seeds = [STAKE_SEED, short.key().as_ref(), owner.key().as_ref()],
        bump = stake.bump,
        constraint = stake.shares == short.shares @ ShortsError::NotAllShares,
        close = owner
    )]
    pub stake: Box<Account<'info, Stake>>,
    /// CHECK: the pool's vault authority. Writable so the close can withdraw sHYUSD in its name.
    #[account(mut, seeds = [VAULT_AUTH_SEED, pool.key().as_ref()], bump = pool.vault_auth_bump)]
    pub vault_auth: UncheckedAccount<'info>,
    #[account(mut, token::mint = pool.xasset_mint, token::authority = owner)]
    pub owner_xasset: Box<Account<'info, TokenAccount>>,
    #[account(mut, token::mint = pool.stable_mint)]
    pub owner_stable: Box<Account<'info, TokenAccount>>,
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
    // Hylo's 14 user_withdraw accounts, when the reserve is larger than the hyUSD in the vault.
}

/// Closes in this instruction. The owner brings the whole remaining xSOL debt.
/// The pool pays Hylo's buy price when that swap is open, and NAV plus the mint
/// fee when it is not. Then the remaining reserve is paid out. No Dutch walk.
/// The pool does not buy on a market.
pub fn handle_close_now(ctx: Context<CloseNow>) -> Result<()> {
    let was_scarce = crate::fees::scarce(&ctx.accounts.pool);
    let clock = Clock::get()?;
    let h = hylo::load_in(&ctx.accounts.hylo_state, &ctx.accounts.oracle, &ctx.accounts.usdc_oracle, ctx.accounts.pool.stable_mint, ctx.accounts.xasset_mint.supply, &clock)?;
    let pool_key = ctx.accounts.pool.key();
    let bump = ctx.accounts.pool.vault_auth_bump;
    let owed = ctx.accounts.short.reserve;
    // One withdrawal covers the debt payment and the payout. Its cost comes off this short.
    let pulled = pull_hyusd(
        pool_key,
        &mut ctx.accounts.pool,
        ctx.accounts.vault_auth.key(),
        &mut ctx.accounts.stable_vault,
        owed,
        ctx.remaining_accounts,
    )?;
    charge_cost(&mut ctx.accounts.pool, &mut ctx.accounts.short, pulled.cost, 0)?;

    let short = &mut ctx.accounts.short;
    short.closing = true;
    if short.debt > 0 {
        let price = if h.can_buy {
            h.buy_price()
        } else {
            h.nav_mid * (E4 + MINT_CLOSE_BPS) / E4
        };
        let x = short.debt as u128;
        let pay = u64::try_from(ceil_div(x * price, E9)).map_err(|_| ShortsError::Math)?;
        require!(pay <= short.reserve, ShortsError::CantCover);
        let x = short.debt;
        pay_into_vault(
            ctx.accounts.owner.to_account_info(),
            ctx.accounts.owner_xasset.to_account_info(),
            ctx.accounts.xasset_vault.to_account_info(),
            x,
        )?;
        pay_from_vault(
            pool_key,
            bump,
            ctx.accounts.vault_auth.to_account_info(),
            ctx.accounts.stable_vault.to_account_info(),
            ctx.accounts.owner_stable.to_account_info(),
            pay,
        )?;
        short.debt = 0;
        short.reserve = short.reserve.checked_sub(pay).ok_or(ShortsError::Math)?;
        let pool = &mut ctx.accounts.pool;
        pool.debt = pool.debt.checked_sub(x).ok_or(ShortsError::Math)?;
        pool.idle = pool.idle.checked_add(x).ok_or(ShortsError::Math)?;
        pool.reserve = pool.reserve.checked_sub(pay).ok_or(ShortsError::Math)?;
        let bps = (price as i128 - h.nav_mid as i128) * 10_000 / h.nav_mid.max(1) as i128;
        msg!("XS fill kind=close_fill xasset={} stable={} price_e9={} bps={} nav_e9={}", x, pay, price, bps, h.nav_mid);
    }
    pay_out_short(
        pool_key,
        bump,
        ctx.accounts.vault_auth.to_account_info(),
        &mut ctx.accounts.stable_vault,
        ctx.accounts.owner_stable.to_account_info(),
        &mut ctx.accounts.pool,
        &ctx.accounts.short,
        ctx.remaining_accounts,
        was_scarce,
    )
}

#[derive(Accounts)]
pub struct CloseOnHylo<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,
    #[account(mut)]
    pub pool: Box<Account<'info, Pool>>,
    #[account(mut, has_one = pool, close = owner)]
    pub short: Box<Account<'info, Short>>,
    /// The closer's stake: every share of the short. It closes with the short.
    #[account(
        mut,
        seeds = [STAKE_SEED, short.key().as_ref(), owner.key().as_ref()],
        bump = stake.bump,
        constraint = stake.shares == short.shares @ ShortsError::NotAllShares,
        close = owner
    )]
    pub stake: Box<Account<'info, Stake>>,
    /// CHECK: the pool's vault authority; it is the user of Hylo's swap.
    #[account(mut, seeds = [VAULT_AUTH_SEED, pool.key().as_ref()], bump = pool.vault_auth_bump)]
    pub vault_auth: UncheckedAccount<'info>,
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
    #[account(mut, token::mint = pool.stable_mint)]
    pub owner_stable: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
    // Remaining accounts: Hylo's 14 swap accounts, then Hylo's 14 Earn Pool withdraw accounts.
}

/// Closes in this instruction by buying the whole debt on Hylo's swap. Hylo's
/// hyUSD → xSOL direction has to be open, and the reserve has to cover Hylo's
/// price. If the swap does not clear the debt, the whole transaction reverts.
pub fn handle_close_on_hylo(ctx: Context<CloseOnHylo>) -> Result<()> {
    let was_scarce = crate::fees::scarce(&ctx.accounts.pool);
    let clock = Clock::get()?;
    let h = hylo::load_in(&ctx.accounts.hylo_state, &ctx.accounts.oracle, &ctx.accounts.usdc_oracle, ctx.accounts.pool.stable_mint, ctx.accounts.xasset_mint.supply, &clock)?;
    require!(h.can_buy, ShortsError::HyloSwapClosed);
    let pool_key = ctx.accounts.pool.key();
    let bump = ctx.accounts.pool.vault_auth_bump;
    let owed = ctx.accounts.short.reserve;
    let stable_mint = ctx.accounts.pool.stable_mint;
    let hylo_state = ctx.accounts.pool.hylo_state;

    let had_debt = ctx.accounts.short.debt > 0;
    let short = &mut ctx.accounts.short;
    short.closing = true;
    let ra = ctx.remaining_accounts;
    if short.debt > 0 {
        let need = h.stable_in_for(short.debt as u128);
        require!(need <= short.reserve as u128, ShortsError::CantCover);
        let oracle = ctx.accounts.pool.oracle;
        let xasset_mint = ctx.accounts.pool.xasset_mint;
        let stable_vault_key = ctx.accounts.pool.stable_vault;
        let xasset_vault_key = ctx.accounts.pool.xasset_vault;
        require!(
            ra.len() >= hylo::SWAP_ACCOUNTS
                && ra[hylo::SWAP_USER].key() == ctx.accounts.vault_auth.key()
                && ra[hylo::SWAP_HYLO].key() == hylo_state
                && ra[hylo::SWAP_ORACLE].key() == oracle
                && ra[hylo::SWAP_STABLE_MINT].key() == stable_mint
                && ra[hylo::SWAP_USER_STABLE].key() == stable_vault_key
                && ra[hylo::SWAP_LEVER_MINT].key() == xasset_mint
                && ra[hylo::SWAP_USER_LEVER].key() == xasset_vault_key
                && ra[hylo::SWAP_PROGRAM].key() == HYLO_PROGRAM_ID,
            ShortsError::BadHyloAccounts
        );
        // Pull the whole reserve first, then measure the swap. The withdrawal must not look like hyUSD the swap spent.
        let pulled = pull_hyusd(
            pool_key,
            &mut ctx.accounts.pool,
            ctx.accounts.vault_auth.key(),
            &mut ctx.accounts.stable_vault,
            owed,
            &ra[hylo::SWAP_ACCOUNTS..],
        )?;
        let short = &mut ctx.accounts.short;
        charge_cost(&mut ctx.accounts.pool, short, pulled.cost, 0)?;
        require!(need <= short.reserve as u128, ShortsError::CantCover);
        let (stable_before, xasset_before) = (ctx.accounts.stable_vault.amount, ctx.accounts.xasset_vault.amount);
        let seeds: &[&[u8]] = &[VAULT_AUTH_SEED, pool_key.as_ref(), &[bump]];
        hylo::swap(&ra[..hylo::SWAP_ACCOUNTS], true, need as u64, &[seeds])?;
        ctx.accounts.stable_vault.reload()?;
        ctx.accounts.xasset_vault.reload()?;
        let got = ctx.accounts.xasset_vault.amount.checked_sub(xasset_before).ok_or(ShortsError::Math)?;
        let spent = stable_before.checked_sub(ctx.accounts.stable_vault.amount).ok_or(ShortsError::Math)?;
        require!(got >= short.debt && spent <= short.reserve, ShortsError::CantCover);
        let debt = short.debt;
        let extra = got - debt;
        short.debt = 0;
        short.reserve = short.reserve.checked_sub(spent).ok_or(ShortsError::Math)?;
        let pool = &mut ctx.accounts.pool;
        pool.debt = pool.debt.checked_sub(debt).ok_or(ShortsError::Math)?;
        pool.idle = pool.idle.checked_add(debt).ok_or(ShortsError::Math)?;
        pool.fee_xasset = pool.fee_xasset.checked_add(extra).ok_or(ShortsError::Math)?;
        pool.reserve = pool.reserve.checked_sub(spent).ok_or(ShortsError::Math)?;
        let price = spent as u128 * E9 / got.max(1) as u128;
        let bps = (price as i128 - h.nav_mid as i128) * 10_000 / h.nav_mid.max(1) as i128;
        msg!("XS fill kind=hylo_buy xasset={} stable={} price_e9={} bps={} nav_e9={}", got, spent, price, bps, h.nav_mid);
    }
    pay_out_short(
        pool_key,
        bump,
        ctx.accounts.vault_auth.to_account_info(),
        &mut ctx.accounts.stable_vault,
        ctx.accounts.owner_stable.to_account_info(),
        &mut ctx.accounts.pool,
        &ctx.accounts.short,
        if had_debt { &ra[hylo::SWAP_ACCOUNTS..] } else { ra },
        was_scarce,
    )
}

#[derive(Accounts)]
pub struct WriteOff<'info> {
    #[account(mut)]
    pub pool: Box<Account<'info, Pool>>,
    #[account(mut, has_one = pool, has_one = owner, close = owner)]
    pub short: Box<Account<'info, Short>>,
    /// CHECK: the short's owner (checked by `has_one`). It only gets the account's rent back.
    #[account(mut)]
    pub owner: UncheckedAccount<'info>,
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

/// Ends a wiped short. Anyone may call it, once the short's reserve no longer covers its
/// debt and the sell route has spent that reserve buying the debt back (it cannot buy one
/// more atom at the route's price, or less than 1 hyUSD is left). The debt left is written off:
/// lenders own that much less xAsset, so every claim is worth less. Nothing pays it back on its own:
/// the admin may choose to (`cover_loss`, research/01 §82). Any hyUSD left goes to the
/// lenders' harvest, to be turned into xAsset. The shorter gets nothing back and owes nothing more: their loss stops at their
/// deposit. A short that is merely closing, or whose reserve still covers its debt, is refused.
///
/// The short's account closes, but every holder's `Stake` stays, the creator's included. That is
/// what keeps the id from being opened again: `open_short` must create the creator's stake at the
/// same address, and it exists. If stakes are ever closed here, old stakes would count their shares
/// against a re-opened short at this address and could take out its new money.
pub fn handle_write_off(ctx: Context<WriteOff>) -> Result<()> {
    let clock = Clock::get()?;
    let now = clock.unix_timestamp;
    let h = hylo::load_in(&ctx.accounts.hylo_state, &ctx.accounts.oracle, &ctx.accounts.usdc_oracle, ctx.accounts.pool.stable_mint, ctx.accounts.xasset_mint.supply, &clock)?;
    let params = ctx.accounts.pool.params;
    let short = &mut ctx.accounts.short;
    let v = short_view(short.reserve, short.debt, &h);
    require!(short.debt > 0 && v.equity <= 0, ShortsError::NotWiped);
    refresh_short(short, &v, &params, now);
    let rp = route_price(SIDE_SELL, short, &v, &h, &params, now);
    require!(
        short.reserve < WIPE_DUST || sell_fill(short, &v, &h, &params, rp.price) == 0,
        ShortsError::ReserveLeft
    );
    let (id, debt, dust) = (short.id, short.debt, short.reserve);
    let short_key = short.key();
    let pool = &mut ctx.accounts.pool;
    // The book is gone: the next deposit opens a new one.
    if pool.book == short_key {
        pool.book = Pubkey::default();
    }
    pool.debt = pool.debt.checked_sub(debt).ok_or(ShortsError::Math)?;
    pool.bad_debt = pool.bad_debt.checked_add(debt).ok_or(ShortsError::Math)?;
    // What hyUSD is left moves from the short's book to the lenders' harvest. It stays in the pool.
    pool.reserve = pool.reserve.checked_sub(dust).ok_or(ShortsError::Math)?;
    pool.harvest_hyusd = pool.harvest_hyusd.checked_add(dust).ok_or(ShortsError::Math)?;
    // What the debt is worth at the upper NAV the harvest turns USDC into xAsset at: what the
    // admin would pay to make lenders whole (`cover_loss`), if it chooses to. Logged only.
    let hole = ceil_div(debt as u128 * h.nav_hi, E9);
    msg!(
        "XS write_off id={} debt={} dust={} bad_debt={} lent={} hole={}",
        id, debt, dust, pool.bad_debt, pool.lent, hole
    );
    Ok(())
}
