//! Hylo's own hyUSD <-> xAsset swap as a filler of the routes.
//!
//! Hylo's swap is open one way at a time (xAsset -> hyUSD at Hylo CR >= 150%,
//! hyUSD -> xAsset under it) and charges Hylo's fee. Whenever it is open in the
//! direction a short needs AND its price is at least as good for the pool as
//! the route's own price at that moment, anyone may make the pool trade on Hylo
//! directly. Until then the route is the better option and keeps its turn.
//! The route's price never goes past Hylo's while Hylo is open, so the pool
//! never pays a filler more than Hylo would charge.
//!
//! The admin can widen that rule (`Pool::hylo_mode`): let a short's owner send
//! their own short to Hylo at once, or let anyone do it whenever Hylo is open.
//! A rebalance sent to Hylo because Hylo was the better option settles at NAV and
//! Hylo's fee is the lenders', like the route's spread. A trade sent there earlier,
//! or an opening or closing trade, pays Hylo's fee from that short's reserve.

use anchor_lang::prelude::*;
use anchor_spl::token::{Mint, TokenAccount};

use super::earn::{charge_cost, pull_hyusd};
use crate::constants::*;
use crate::error::ShortsError;
use crate::hylo::{self, *};
use crate::math::*;
use crate::state::*;

#[derive(Accounts)]
pub struct RebalanceOnHylo<'info> {
    /// Anyone. It matters who only under HYLO_OWNER_FAST, where the short's owner needn't wait.
    pub caller: Signer<'info>,
    #[account(mut)]
    pub pool: Box<Account<'info, Pool>>,
    #[account(mut, has_one = pool)]
    pub short: Box<Account<'info, Short>>,
    /// CHECK: the pool's vault authority; it is the "user" of Hylo's swap.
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
    /// CHECK: the caller's stake in this short. Read only under HYLO_OWNER_FAST, where the
    /// caller must hold every share; any account will do otherwise.
    pub caller_stake: UncheckedAccount<'info>,
    // Remaining accounts: Hylo's 14 swap accounts, then, when this trade buys the xAsset,
    // Hylo's 14 Earn Pool withdraw accounts.
}

/// `max_amount` caps the trade: hyUSD to spend when the short's sell route is
/// open, xAsset to sell when its buy route is open. u64::MAX means "as much as
/// brings the short back to its target".
pub fn handle_rebalance_on_hylo(ctx: Context<RebalanceOnHylo>, max_amount: u64) -> Result<()> {
    let clock = Clock::get()?;
    let now = clock.unix_timestamp;
    let h = hylo::load_in(&ctx.accounts.hylo_state, &ctx.accounts.oracle, &ctx.accounts.usdc_oracle, ctx.accounts.pool.stable_mint, ctx.accounts.xasset_mint.supply, &clock)?;
    let params = ctx.accounts.pool.params;
    let idle = ctx.accounts.pool.idle;
    let mode = ctx.accounts.pool.hylo_mode;

    let short = &mut ctx.accounts.short;
    let v = short_view(short.reserve, short.debt, &h);
    refresh_short(short, &v, &params, now);
    let side = short.route_side;
    require!(side != SIDE_NONE, ShortsError::RouteClosed);
    let rp = route_price(side, short, &v, &h, &params, now);
    let buying = side == SIDE_SELL;
    require!(if buying { h.can_buy } else { h.can_sell }, ShortsError::HyloSwapClosed);
    // Without waiting for the route: anyone under HYLO_FIRST; under HYLO_OWNER_FAST, a caller who
    // holds every share. Not the creator as such: once others hold shares, the creator could
    // otherwise make them pay Hylo's fee, even after selling every share of their own.
    let at_once = mode == HYLO_FIRST
        || (mode == HYLO_OWNER_FAST && holds_all(&ctx.accounts.caller_stake, &short.key(), &ctx.accounts.caller.key(), short.shares));
    if !rp.hylo_better && !at_once {
        log_hylo(&h);
        log_short("refused", short, &h, &params, idle, now);
        return err!(ShortsError::RouteStillBetter);
    }
    // When Hylo is the better option for a rebalance, the trade settles at NAV and Hylo's
    // price (its fee) is the lenders' gain or loss, as the route's spread would have been.
    // A caller who sends the short to Hylo before it is the better option pays the fee
    // from that short's reserve, as before.
    let to_lenders = at_nav(short) && rp.hylo_better;
    let amount = if buying {
        if to_lenders {
            let d = sell_fill(short, &v, &h, &params, h.nav_mid);
            require!(d > 0, ShortsError::NothingToFill);
            (d * h.nav_mid / E9).min(spendable(short.reserve) as u128).min(max_amount as u128)
        } else {
            let x = sell_fill(short, &v, &h, &params, h.buy_price());
            require!(x > 0, ShortsError::NothingToFill);
            h.stable_in_for(x).min(short.reserve as u128).min(max_amount as u128)
        }
    } else {
        if to_lenders {
            buy_fill(short, &v, &h, &params, h.nav_mid, u64::MAX) * h.nav_mid / h.sell_price().max(1)
        } else {
            buy_fill(short, &v, &h, &params, h.sell_price(), idle)
        }
        .min(idle as u128)
        .min(h.max_sell_stable * E9 / h.nav_lo)
        .min(max_amount as u128)
    };
    require!(amount > 0, ShortsError::NothingToFill);

    // Only Hylo's program is ever called, and only with the pool's own vaults.
    // A buy that needs more hyUSD than the vault holds withdraws sHYUSD first, from the accounts after the swap's 14.
    let ra = ctx.remaining_accounts;
    let pool_key = ctx.accounts.pool.key();
    let bump = ctx.accounts.pool.vault_auth_bump;
    let hylo_state = ctx.accounts.pool.hylo_state;
    let oracle = ctx.accounts.pool.oracle;
    let stable_mint = ctx.accounts.pool.stable_mint;
    let stable_vault_key = ctx.accounts.pool.stable_vault;
    let xasset_mint = ctx.accounts.pool.xasset_mint;
    let xasset_vault_key = ctx.accounts.pool.xasset_vault;
    require!(
        ra.len() >= SWAP_ACCOUNTS
            && ra[SWAP_USER].key() == ctx.accounts.vault_auth.key()
            && ra[SWAP_HYLO].key() == hylo_state
            && ra[SWAP_ORACLE].key() == oracle
            && ra[SWAP_STABLE_MINT].key() == stable_mint
            && ra[SWAP_USER_STABLE].key() == stable_vault_key
            && ra[SWAP_LEVER_MINT].key() == xasset_mint
            && ra[SWAP_USER_LEVER].key() == xasset_vault_key
            && ra[SWAP_PROGRAM].key() == HYLO_PROGRAM_ID,
        ShortsError::BadHyloAccounts
    );
    let spend = u64::try_from(amount).map_err(|_| ShortsError::Math)?;
    if buying {
        let pulled = pull_hyusd(
            pool_key,
            &mut ctx.accounts.pool,
            ctx.accounts.vault_auth.key(),
            &mut ctx.accounts.stable_vault,
            spend,
            &ra[SWAP_ACCOUNTS..],
        )?;
        require!(ctx.accounts.stable_vault.amount >= spend, ShortsError::EarnShort);
        charge_cost(&mut ctx.accounts.pool, &mut ctx.accounts.short, pulled.cost, spend)?;
    }
    let (stable_before, xasset_before) = (ctx.accounts.stable_vault.amount, ctx.accounts.xasset_vault.amount);
    let seeds: &[&[u8]] = &[VAULT_AUTH_SEED, pool_key.as_ref(), &[bump]];
    hylo::swap(&ra[..SWAP_ACCOUNTS], buying, spend, &[seeds])?;
    ctx.accounts.stable_vault.reload()?;
    ctx.accounts.xasset_vault.reload()?;
    let (stable_after, xasset_after) = (ctx.accounts.stable_vault.amount, ctx.accounts.xasset_vault.amount);

    // Settle from what actually moved, and hold Hylo to a price (1 bp of slack): the route's
    // own price when Hylo beat it, Hylo's quoted price when the trade went there at once.
    let limit = if buying { rp.own.max(h.buy_price()) } else { rp.own.min(h.sell_price()) };
    let short = &mut ctx.accounts.short;
    let pool = &mut ctx.accounts.pool;
    let (xasset, stable, debt_moved, lenders) = if buying {
        let got = xasset_after.checked_sub(xasset_before).ok_or(ShortsError::Math)?;
        let spent = stable_before.checked_sub(stable_after).ok_or(ShortsError::Math)?;
        require!(
            got > 0 && spent as u128 * E9 * 10_000 <= got as u128 * limit * 10_001,
            ShortsError::HyloWorseThanRoute
        );
        if to_lenders {
            // All of what Hylo handed back is the lenders'; the short repays the debt its hyUSD buys at NAV.
            let repaid = (nav_debt(spent as u128, h.nav_mid, false) as u64).min(short.debt);
            short.debt -= repaid;
            short.reserve = short.reserve.checked_sub(spent).ok_or(ShortsError::Math)?;
            pool.debt -= repaid;
            pool.idle = pool.idle.checked_add(got).ok_or(ShortsError::Math)?;
            pool.reserve = pool.reserve.checked_sub(spent).ok_or(ShortsError::Math)?;
            (got, spent, repaid, lenders_xasset(-(repaid as i128), got as i128))
        } else {
            // Hylo can hand back a few atoms more than the debt. Those are owed to no lender,
            // so they go to the fee balance, as in `close_on_hylo`; only the debt repaid is idle again.
            let cut = got.min(short.debt);
            short.debt -= cut;
            short.reserve = short.reserve.checked_sub(spent).ok_or(ShortsError::Math)?;
            pool.debt -= cut;
            pool.idle = pool.idle.checked_add(cut).ok_or(ShortsError::Math)?;
            pool.fee_xasset = pool.fee_xasset.checked_add(got - cut).ok_or(ShortsError::Math)?;
            pool.reserve = pool.reserve.checked_sub(spent).ok_or(ShortsError::Math)?;
            (got, spent, cut, 0)
        }
    } else {
        let sold = xasset_before.checked_sub(xasset_after).ok_or(ShortsError::Math)?;
        let received = stable_after.checked_sub(stable_before).ok_or(ShortsError::Math)?;
        require!(
            sold > 0 && received as u128 * E9 * 10_000 >= sold as u128 * limit * 9_999,
            ShortsError::HyloWorseThanRoute
        );
        let owed = if to_lenders { nav_debt(received as u128, h.nav_mid, true) as u64 } else { sold };
        short.debt = short.debt.checked_add(owed).ok_or(ShortsError::Math)?;
        short.reserve = short.reserve.checked_add(received).ok_or(ShortsError::Math)?;
        pool.idle = pool.idle.checked_sub(sold).ok_or(ShortsError::Math)?;
        pool.debt = pool.debt.checked_add(owed).ok_or(ShortsError::Math)?;
        pool.reserve = pool.reserve.checked_add(received).ok_or(ShortsError::Math)?;
        (sold, received, owed, lenders_xasset(owed as i128, -(sold as i128)))
    };
    // When it settled at NAV, Hylo's price is the lenders' gain or loss, in yxSOL's withdrawal value now (research/01 §124).
    crate::fees::vest_at_once(pool, lenders);
    let after = short_view(short.reserve, short.debt, &h);
    refresh_short(short, &after, &params, now);

    let price = stable as u128 * E9 / xasset as u128;
    let bps = (price as i128 - h.nav_mid as i128) * 10_000 / h.nav_mid as i128;
    msg!(
        "XS fill kind={} xasset={} stable={} price_e9={} bps={} nav_e9={} debt={} lenders={}",
        if buying { "hylo_buy" } else { "hylo_sell" },
        xasset,
        stable,
        price,
        bps,
        h.nav_mid,
        debt_moved,
        lenders
    );
    // The NAV in this line is from before the swap; Hylo's fee stays in its pool and lifts NAV a little.
    log_short("after", &ctx.accounts.short, &h, &params, ctx.accounts.pool.idle, now);
    Ok(())
}

/// True when `stake` is `holder`'s stake in `short` and holds all `shares`.
fn holds_all(stake: &AccountInfo, short: &Pubkey, holder: &Pubkey, shares: u64) -> bool {
    let (expected, _) = Pubkey::find_program_address(&[STAKE_SEED, short.as_ref(), holder.as_ref()], &crate::ID);
    if stake.key() != expected || *stake.owner != crate::ID {
        return false;
    }
    let Ok(data) = stake.try_borrow_data() else { return false };
    match Stake::try_deserialize(&mut &data[..]) {
        Ok(st) => st.short == *short && st.holder == *holder && st.shares == shares && shares > 0,
        Err(_) => false,
    }
}
