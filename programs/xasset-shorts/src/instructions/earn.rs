//! Hylo's Earn Pool. Surplus hyUSD is deposited and held as sHYUSD (the token
//! the docs call eHYUSD; same mint). This program does not hold jitoSOL or hyloSOL,
//! and it does not call Hylo's `harvest_yield`: Hylo runs that and pays this pool.
//!
//! A 15% slice of the shorts' reserve stays as hyUSD. A payment that needs more
//! withdraws sHYUSD inside the same instruction. There is no standalone withdraw:
//! a caller could otherwise pull the position out and put it back, paying the
//! 0.1% withdrawal fee on every loop. The hyUSD comes back to this vault either way.
//! That fee, and Hylo's rounding, is charged to the short whose payment needed it.
//!
//! The harvest copies how Hylo harvests its LSTs. Hylo keeps each LST's SOL price with
//! the epoch it was read in (`LstSolPrice { price, epoch }`), and once an epoch it mints
//! hyUSD for the rise since the last price. Here the price is the Earn Pool's hyUSD per
//! sHYUSD. Once an epoch, after Hylo's own harvest, `harvest` reads it, books
//! `sHYUSD held * rise` as yield, gives 5% to the protocol and the rest to lenders.
//! `convert_harvest` turns the lenders' hyUSD into xAsset without a market: a short on its
//! buy route takes that hyUSD into its reserve and the same count of xAsset as debt, as a
//! hyUSD deposit does (`lend_stable`), but no new claim is made, so each claim is worth more.

use anchor_lang::prelude::*;
use anchor_lang::solana_program::{
    instruction::{AccountMeta, Instruction},
    program::invoke_signed,
};
use anchor_spl::associated_token::AssociatedToken;
use anchor_spl::token::{Mint, Token, TokenAccount};

use crate::constants::*;
use crate::error::ShortsError;
use crate::hylo::ceil_div;
use crate::hylo;
use crate::state::Pool;

const TOKEN_PROGRAM: Pubkey = pubkey!("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const POOL_CONFIG_DISC: [u8; 8] = [26, 108, 14, 123, 116, 230, 129, 43];
/// `user_deposit(amount_stablecoin, slippage_config)`.
const IX_USER_DEPOSIT: [u8; 8] = [186, 198, 140, 233, 129, 39, 98, 153];
/// `user_withdraw(amount_lp_token, slippage_config)`. The amount is sHYUSD burned, not hyUSD out.
const IX_USER_WITHDRAW: [u8; 8] = [53, 254, 26, 242, 119, 237, 73, 33];

const DEPOSIT_ACCOUNTS: usize = 13;
const WITHDRAW_ACCOUNTS: usize = 14;
/// Writable flags in Hylo's order. The user is the only signer, and it signs as the vault authority.
const DEPOSIT_WRITABLE: [bool; DEPOSIT_ACCOUNTS] = [
    true, false, false, false, true, true, false, true, false, true, false, false, false,
];
const WITHDRAW_WRITABLE: [bool; WITHDRAW_ACCOUNTS] = [
    true, true, false, false, true, false, true, true, false, true, true, false, false, false,
];

#[derive(Accounts)]
pub struct EarnDeposit<'info> {
    #[account(mut)]
    pub caller: Signer<'info>,
    #[account(mut)]
    pub pool: Box<Account<'info, Pool>>,
    /// CHECK: the vault authority. It is the user of Hylo's deposit and signs the CPI.
    #[account(mut, seeds = [VAULT_AUTH_SEED, pool.key().as_ref()], bump = pool.vault_auth_bump)]
    pub vault_auth: UncheckedAccount<'info>,
    #[account(mut, address = pool.stable_vault)]
    pub stable_vault: Box<Account<'info, TokenAccount>>,
    #[account(address = SHYUSD_MINT)]
    pub shyusd_mint: Box<Account<'info, Mint>>,
    #[account(
        init_if_needed,
        payer = caller,
        associated_token::mint = shyusd_mint,
        associated_token::authority = vault_auth,
    )]
    pub lp_vault: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
    // Remaining accounts: Hylo's 13 user_deposit accounts, in Hylo's order, user = vault_auth.
}

/// Deposits hyUSD into the Earn Pool. `amount == 0` deposits whatever sits above the cash slice.
/// A passed amount is capped at that surplus. Under 1 hyUSD is skipped when the caller asked
/// for the surplus, and refused when they named an amount.
pub fn handle_earn_deposit(ctx: Context<EarnDeposit>, amount: u64) -> Result<()> {
    // A USDC pool holds no Earn Pool position (research/01 §47).
    require_keys_eq!(ctx.accounts.pool.stable_mint, HYUSD_MINT, ShortsError::BadEarnAccounts);
    let epoch = Clock::get()?.epoch;
    if ctx.accounts.pool.earn_nav_e12 != 0 {
        // New sHYUSD is booked at the harvested price, so that price must be this epoch's.
        require!(ctx.accounts.pool.earn_epoch == epoch, ShortsError::HarvestFirst);
    }
    let reserve = ctx.accounts.pool.reserve;
    let floor = floor_of(reserve);
    let surplus = ctx.accounts.stable_vault.amount.saturating_sub(floor);
    let deposit = if amount == 0 { surplus } else { amount.min(surplus) };
    if deposit < MIN_SHORT_DEPOSIT {
        if amount == 0 {
            msg!("XS earn_deposit skipped surplus={}", surplus);
            return Ok(());
        }
        return err!(ShortsError::AmountTooSmall);
    }
    let ra = ctx.remaining_accounts;
    require!(ra.len() >= DEPOSIT_ACCOUNTS, ShortsError::BadEarnAccounts);
    check_accounts(
        &ra[..DEPOSIT_ACCOUNTS],
        &DEPOSIT_KEYS,
        ctx.accounts.vault_auth.key(),
        ctx.accounts.pool.hylo_state,
        ctx.accounts.stable_vault.key(),
        ctx.accounts.lp_vault.key(),
        true,
    )?;
    let before = ctx.accounts.stable_vault.amount;
    let pool_key = ctx.accounts.pool.key();
    let bump = ctx.accounts.pool.vault_auth_bump;
    let seeds: &[&[u8]] = &[VAULT_AUTH_SEED, pool_key.as_ref(), &[bump]];
    earn_cpi(&ra[..DEPOSIT_ACCOUNTS], &IX_USER_DEPOSIT, &DEPOSIT_WRITABLE, deposit, &[seeds])?;
    ctx.accounts.stable_vault.reload()?;
    let sent = before.checked_sub(ctx.accounts.stable_vault.amount).ok_or(ShortsError::Math)?;
    let pool = &mut ctx.accounts.pool;
    pool.earn_principal = pool.earn_principal.checked_add(sent).ok_or(ShortsError::Math)?;
    if pool.earn_nav_e12 == 0 {
        // The first deposit sets the starting price, read after the deposit, as Hylo seeds an LST's price.
        let nav = earn_nav_e12(&ra[D_STABLE_POOL], &ra[D_LP_MINT])?;
        pool.earn_nav_e12 = u64::try_from(nav).map_err(|_| ShortsError::Math)?;
        pool.earn_epoch = epoch;
    }
    msg!("XS earn_deposit hyusd={} principal={} nav_e12={}", sent, pool.earn_principal, pool.earn_nav_e12);
    Ok(())
}

#[derive(Accounts)]
pub struct Harvest<'info> {
    #[account(mut)]
    pub pool: Box<Account<'info, Pool>>,
    /// CHECK: the pool's vault authority, owner of the sHYUSD account.
    #[account(seeds = [VAULT_AUTH_SEED, pool.key().as_ref()], bump = pool.vault_auth_bump)]
    pub vault_auth: UncheckedAccount<'info>,
    #[account(address = pool.stable_vault)]
    pub stable_vault: Box<Account<'info, TokenAccount>>,
    #[account(address = SHYUSD_MINT)]
    pub shyusd_mint: Box<Account<'info, Mint>>,
    /// The pool's own sHYUSD account (the associated account, so no other account can stand in for it).
    #[account(associated_token::mint = shyusd_mint, associated_token::authority = vault_auth)]
    pub lp_vault: Box<Account<'info, TokenAccount>>,
    /// Hylo's Earn Pool hyUSD account. With the sHYUSD supply it gives the Earn Pool's price.
    #[account(address = EARN_HYUSD_POOL)]
    pub earn_hyusd: Box<Account<'info, TokenAccount>>,
    /// CHECK: Hylo's state, read for the epoch of Hylo's own harvest.
    #[account(address = pool.hylo_state)]
    pub hylo_state: UncheckedAccount<'info>,
}

/// Once an epoch, after Hylo has paid its LST yield into the Earn Pool: the rise in the Earn
/// Pool's price since the last harvest, times the sHYUSD held, is the yield. 5% to the protocol,
/// the rest to lenders as hyUSD waiting to become xAsset. The yield is capped at what the pool
/// holds above what it owes, so rounding and earlier fees are made good before anything is paid.
/// If the price fell, nothing is paid and the old price stays until yield makes the gap good.
/// Anyone may call it.
pub fn handle_harvest(ctx: Context<Harvest>) -> Result<()> {
    require_keys_eq!(ctx.accounts.pool.stable_mint, HYUSD_MINT, ShortsError::BadEarnAccounts);
    let epoch = Clock::get()?.epoch;
    require!(hylo::yield_harvest_epoch(&ctx.accounts.hylo_state)? == epoch, ShortsError::HyloNotHarvested);
    let shares = ctx.accounts.lp_vault.amount as u128;
    let supply = ctx.accounts.shyusd_mint.supply as u128;
    require!(supply > 0, ShortsError::EarnShort);
    let nav = ctx.accounts.earn_hyusd.amount as u128 * E12 / supply;
    let cash = ctx.accounts.stable_vault.amount as u128;
    let pool = &mut ctx.accounts.pool;
    require!(epoch > pool.earn_epoch, ShortsError::AlreadyHarvested);
    let prev = pool.earn_nav_e12 as u128;
    let mut gain = 0u128;
    if prev > 0 && nav > prev {
        let rise = shares * (nav - prev) / E12;
        let holds = cash + shares * nav / E12;
        let owes = pool.reserve as u128 + pool.harvest_hyusd as u128 + pool.fee_hyusd as u128 + pool.backstop_hyusd as u128;
        gain = rise.min(holds.saturating_sub(owes));
    }
    if nav > prev {
        pool.earn_nav_e12 = u64::try_from(nav).map_err(|_| ShortsError::Math)?;
    }
    pool.earn_epoch = epoch;
    let gain = u64::try_from(gain).map_err(|_| ShortsError::Math)?;
    let fee = credit_harvest(pool, gain)?;
    msg!(
        "XS harvest epoch={} nav_e12={} prev_e12={} shares={} gain={} fee={} pot={}",
        epoch, nav, prev, shares, gain, fee, pool.harvest_hyusd
    );
    Ok(())
}

/// Splits harvested hyUSD between lenders and the protocol. Returns the protocol's cut.
fn credit_harvest(pool: &mut Pool, gain: u64) -> Result<u64> {
    let fee = (gain as u128 * HARVEST_FEE_BPS / E4) as u64;
    pool.harvest_hyusd = pool.harvest_hyusd.checked_add(gain - fee).ok_or(ShortsError::Math)?;
    // The protocol's cut, like every protocol fee (fees.rs).
    crate::fees::book_protocol(pool, fee)?;
    Ok(fee)
}

/// hyUSD per sHYUSD at 12 decimals, from the Earn Pool's hyUSD account and the sHYUSD mint.
fn earn_nav_e12(pool_hyusd: &AccountInfo, lp_mint: &AccountInfo) -> Result<u128> {
    let supply = mint_supply(lp_mint)? as u128;
    require!(supply > 0, ShortsError::EarnShort);
    Ok(token_amount(pool_hyusd)? as u128 * E12 / supply)
}

/// What a withdrawal cost: the hyUSD the burned sHYUSD was booked at, less what came back.
pub(crate) struct Pulled {
    pub cost: u64,
    /// The pool holds no sHYUSD any more. Only then may a payout come up short (the last one out).
    pub emptied: bool,
}

/// Charges a withdrawal's cost to the short whose payment needed it, leaving `keep` of its
/// reserve for that payment. What the short cannot bear comes out of the lenders' harvest,
/// then the protocol's cut, then any backstop an older build left; past that the trade reverts.
pub(crate) fn charge_cost(pool: &mut Pool, short: &mut crate::state::Short, cost: u64, keep: u64) -> Result<()> {
    if cost == 0 {
        return Ok(());
    }
    let own = cost.min(short.reserve.saturating_sub(keep));
    short.reserve -= own;
    pool.reserve = pool.reserve.checked_sub(own).ok_or(ShortsError::Math)?;
    charge_pots(pool, cost - own)?;
    msg!("XS earn_cost id={} cost={} short_paid={}", short.id, cost, own);
    Ok(())
}

pub(crate) fn charge_pots(pool: &mut Pool, mut rest: u64) -> Result<()> {
    let h = rest.min(pool.harvest_hyusd);
    pool.harvest_hyusd -= h;
    rest -= h;
    let f = rest.min(pool.fee_hyusd);
    pool.fee_hyusd -= f;
    rest -= f;
    let b = rest.min(pool.backstop_hyusd);
    pool.backstop_hyusd -= b;
    rest -= b;
    require!(rest == 0, ShortsError::EarnShort);
    Ok(())
}

/// Brings `need` hyUSD into the stable vault, withdrawing sHYUSD when the vault is short.
/// Does nothing when the vault already holds enough, including when no Earn accounts were passed.
/// The withdrawal fee is read from Hylo's pool and grossed up, so one withdrawal covers `need`
/// when the position can; otherwise everything held is withdrawn. The caller checks the vault
/// and charges the returned cost (`charge_cost`). A rise in the Earn Pool's price since the last
/// harvest, realised early, goes to the harvest.
pub(crate) fn pull_hyusd<'v>(
    pool_key: Pubkey,
    pool: &mut Pool,
    user: Pubkey,
    stable_vault: &mut Account<'v, TokenAccount>,
    need: u64,
    remaining: &[AccountInfo],
) -> Result<Pulled> {
    if need == 0 || stable_vault.amount >= need {
        return Ok(Pulled { cost: 0, emptied: false });
    }
    require_keys_eq!(pool.stable_mint, HYUSD_MINT, ShortsError::BadEarnAccounts);
    require!(remaining.len() >= WITHDRAW_ACCOUNTS, ShortsError::BadEarnAccounts);
    let ra = &remaining[..WITHDRAW_ACCOUNTS];
    check_accounts(ra, &WITHDRAW_KEYS, user, pool.hylo_state, stable_vault.key(), Pubkey::default(), false)?;
    let ours_before = token_amount(&ra[W_USER_LP])?;
    if ours_before == 0 {
        return Ok(Pulled { cost: 0, emptied: true });
    }
    let shortfall = need - stable_vault.amount;
    let supply = mint_supply(&ra[W_LP_MINT])?;
    let pool_hyusd = token_amount(&ra[W_STABLE_POOL])?;
    let fee_bps = withdrawal_fee_bps(&ra[W_CONFIG])?;
    require!(supply > 0 && pool_hyusd > 0, ShortsError::EarnShort);
    let want = lp_for(shortfall, fee_bps, supply, pool_hyusd)?;
    let burn = want.min(ours_before);

    let before = stable_vault.amount;
    let seeds: &[&[u8]] = &[VAULT_AUTH_SEED, pool_key.as_ref(), &[pool.vault_auth_bump]];
    earn_cpi(ra, &IX_USER_WITHDRAW, &WITHDRAW_WRITABLE, burn, &[seeds])?;
    stable_vault.reload()?;
    let net = stable_vault.amount.checked_sub(before).ok_or(ShortsError::Math)?;
    let ours_after = token_amount(&ra[W_USER_LP])?;
    let burned = ours_before.saturating_sub(ours_after);
    if pool.earn_principal > 0 && burned > 0 {
        let cut = (pool.earn_principal as u128) * burned as u128 / ours_before as u128;
        pool.earn_principal = pool.earn_principal.saturating_sub(cut as u64);
    }
    let book = if pool.earn_nav_e12 == 0 {
        net
    } else {
        u64::try_from(burned as u128 * pool.earn_nav_e12 as u128 / E12).map_err(|_| ShortsError::Math)?
    };
    let cost = book.saturating_sub(net);
    credit_harvest(pool, net.saturating_sub(book))?;
    msg!("XS earn_withdraw lp={} hyusd={} book={} cost={} vault={}", burned, net, book, cost, stable_vault.amount);
    Ok(Pulled { cost, emptied: ours_after == 0 })
}

fn floor_of(reserve: u64) -> u64 {
    (reserve as u128 * CASH_SLICE_BPS / 10_000) as u64
}

/// sHYUSD to burn so the hyUSD after Hylo's fee covers `shortfall`.
/// Hylo pays `floor(lp * pool / supply)`, then takes `ceil(that * fee)`.
fn lp_for(shortfall: u64, fee_bps: u64, supply: u64, pool_hyusd: u64) -> Result<u64> {
    let keep = 10_000u128.checked_sub(fee_bps as u128).ok_or(ShortsError::Math)?;
    require!(keep > 0, ShortsError::EarnShort);
    let mut gross = ceil_div((shortfall as u128) * 10_000, keep);
    for _ in 0..8 {
        let fee = ceil_div(gross * fee_bps as u128, 10_000);
        if gross > fee && gross - fee >= shortfall as u128 {
            break;
        }
        gross += 1;
    }
    let mut lp = ceil_div(gross * supply as u128, pool_hyusd as u128);
    for _ in 0..8 {
        if lp * pool_hyusd as u128 / supply as u128 >= gross {
            break;
        }
        lp += 1;
    }
    u64::try_from(lp).map_err(|_| error!(ShortsError::Math))
}

/// Withdrawal fee in bps. Hylo stores a `UFixValue64` at byte 43 of PoolConfig: 10 bps is bits 10, exp -4.
fn withdrawal_fee_bps(ai: &AccountInfo) -> Result<u64> {
    require_keys_eq!(*ai.owner, EARN_POOL_PROGRAM_ID, ShortsError::BadEarnAccounts);
    let d = ai.try_borrow_data()?;
    require!(d.len() >= 52 && d[..8] == POOL_CONFIG_DISC, ShortsError::BadEarnAccounts);
    let bits = u64::from_le_bytes(d[43..51].try_into().unwrap());
    let exp = d[51] as i8;
    let shift = exp as i32 + 4;
    require!((-8..=8).contains(&shift), ShortsError::BadEarnAccounts);
    let bps = if shift >= 0 {
        bits.checked_mul(10u64.pow(shift as u32)).ok_or(ShortsError::Math)?
    } else {
        bits / 10u64.pow((-shift) as u32)
    };
    require!(bps < 10_000, ShortsError::BadEarnAccounts);
    Ok(bps)
}

fn token_amount(ai: &AccountInfo) -> Result<u64> {
    let d = ai.try_borrow_data()?;
    require!(d.len() >= 72, ShortsError::BadEarnAccounts);
    Ok(u64::from_le_bytes(d[64..72].try_into().unwrap()))
}

fn mint_supply(ai: &AccountInfo) -> Result<u64> {
    let d = ai.try_borrow_data()?;
    require!(d.len() >= 44, ShortsError::BadEarnAccounts);
    Ok(u64::from_le_bytes(d[36..44].try_into().unwrap()))
}

/// Fixed pubkeys in Hylo's account order. `None` is filled with the vault, its hyUSD account,
/// Hylo's state, or the sHYUSD account.
struct Slot {
    key: Option<Pubkey>,
    /// On a withdraw this slot is the user's sHYUSD account, checked by mint and owner.
    lp: bool,
}

const DEPOSIT_KEYS: [Slot; DEPOSIT_ACCOUNTS] = [
    Slot { key: None, lp: false },
    Slot { key: Some(EARN_POOL_CONFIG), lp: false },
    Slot { key: None, lp: false },
    Slot { key: Some(HYUSD_MINT), lp: false },
    Slot { key: None, lp: false },
    Slot { key: None, lp: true },
    Slot { key: Some(EARN_POOL_AUTH), lp: false },
    Slot { key: Some(EARN_HYUSD_POOL), lp: false },
    Slot { key: Some(SHYUSD_AUTH), lp: false },
    Slot { key: Some(SHYUSD_MINT), lp: false },
    Slot { key: Some(TOKEN_PROGRAM), lp: false },
    Slot { key: Some(EARN_EVENT_AUTH), lp: false },
    Slot { key: Some(EARN_POOL_PROGRAM_ID), lp: false },
];
const D_STABLE_POOL: usize = 7;
const D_LP_MINT: usize = 9;
const W_CONFIG: usize = 1;
const W_USER_LP: usize = 7;
const W_STABLE_POOL: usize = 9;
const W_LP_MINT: usize = 10;
const WITHDRAW_KEYS: [Slot; WITHDRAW_ACCOUNTS] = [
    Slot { key: None, lp: false },
    Slot { key: Some(EARN_POOL_CONFIG), lp: false },
    Slot { key: None, lp: false },
    Slot { key: Some(HYUSD_MINT), lp: false },
    Slot { key: None, lp: false },
    Slot { key: Some(HYUSD_FEE_AUTH), lp: false },
    Slot { key: Some(HYUSD_FEE_VAULT), lp: false },
    Slot { key: None, lp: true },
    Slot { key: Some(EARN_POOL_AUTH), lp: false },
    Slot { key: Some(EARN_HYUSD_POOL), lp: false },
    Slot { key: Some(SHYUSD_MINT), lp: false },
    Slot { key: Some(TOKEN_PROGRAM), lp: false },
    Slot { key: Some(EARN_EVENT_AUTH), lp: false },
    Slot { key: Some(EARN_POOL_PROGRAM_ID), lp: false },
];

fn check_accounts(
    ra: &[AccountInfo],
    slots: &[Slot],
    user: Pubkey,
    hylo_state: Pubkey,
    user_stable: Pubkey,
    lp_vault: Pubkey,
    deposit: bool,
) -> Result<()> {
    for (i, slot) in slots.iter().enumerate() {
        let ai = &ra[i];
        let expected = match i {
            0 => Some(user),
            2 => Some(hylo_state),
            4 => Some(user_stable),
            _ if deposit && slot.lp => Some(lp_vault),
            _ => slot.key,
        };
        if let Some(key) = expected {
            require_keys_eq!(*ai.key, key, ShortsError::BadEarnAccounts);
        }
        if slot.lp && !deposit {
            let d = ai.try_borrow_data()?;
            require!(d.len() >= 64, ShortsError::BadEarnAccounts);
            require!(d[..32] == SHYUSD_MINT.to_bytes(), ShortsError::BadEarnAccounts);
            require!(d[32..64] == user.to_bytes(), ShortsError::BadEarnAccounts);
        }
    }
    Ok(())
}

fn earn_cpi<'info>(
    accounts: &[AccountInfo<'info>],
    disc: &[u8; 8],
    writable: &[bool],
    amount: u64,
    signer_seeds: &[&[&[u8]]],
) -> Result<()> {
    let metas = accounts
        .iter()
        .enumerate()
        .map(|(i, a)| AccountMeta {
            pubkey: *a.key,
            is_signer: i == 0,
            is_writable: writable[i],
        })
        .collect();
    let mut data = Vec::with_capacity(17);
    data.extend_from_slice(disc);
    data.extend_from_slice(&amount.to_le_bytes());
    data.push(0); // slippage_config: None. The vault balances are checked after the call.
    let ix = Instruction { program_id: EARN_POOL_PROGRAM_ID, accounts: metas, data };
    invoke_signed(&ix, accounts, signer_seeds).map_err(Into::into)
}
