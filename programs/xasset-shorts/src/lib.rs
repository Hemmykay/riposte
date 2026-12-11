//! Shorts on Hylo's xAssets, funded by xAsset lenders. Scaffold.
//!
//! - Lenders deposit an xAsset (xSOL) and are owed the same amount back.
//! - Each short is isolated: its own hyUSD reserve, its own xAsset debt.
//! - The band is Hylo's leverage on SOL: a new short opens at 3x, nothing trades
//!   between 2.54x and 3.86x, and a route fills back to just inside the edge it crossed.
//!   A route's price is where the short's leverage sits between the inner and the
//!   outer bound, as Hylo prices its own: the full spread is paid at 6x and at 2.33x.
//!   There is no clock. A closing short pays the sell route's last price.
//! - A short whose reserve no longer covers its debt is wiped. The shorter's loss
//!   stops at the deposit. The program closes it, the sell route spends what reserve
//!   is left on the debt, and `write_off` moves the rest onto the lenders' claim.
//! - The pool never trades at market. It nets shorts against each other, posts
//!   routes priced off Hylo's NAV, and trades on Hylo's own swap whenever that
//!   swap is open in the needed direction and is the better price.
//!
//! - Each short is split into shares. Anyone may add hyUSD to a short for shares at its value,
//!   any holder may take part out at once, and holders may list shares for others to buy
//!   (instructions/shares.rs). A full close needs every share.
//!
//! - The admin sets the ladder, the route prices, how Hylo's swap may be used,
//!   a cap, and can pause new shorts and new lending (instructions/admin.rs).
//!
//! Surplus hyUSD, above a 15% cash slice of the shorts' reserve, is deposited
//! into Hylo's Earn Pool and held as sHYUSD. A payment that needs more hyUSD
//! withdraws it in the same instruction. Once an epoch, after Hylo's own harvest,
//! `harvest` books the Earn Pool's price rise times the sHYUSD held (5% to the protocol)
//! and `convert_harvest` turns the lenders' part into xAsset through a short on its buy
//! route. A lender claim is worth `(idle + debt) / lent` of the xAsset.
//!
//! Not in the scaffold: the taper, a borrow rate, the lenders' 20% a year cap, a way
//! for the protocol to take out its hyUSD, and the Jupiter / Titan adapter that would
//! list the routes. See research/08 and research/09.

pub mod constants;
pub mod error;
pub mod fees;
pub mod hylo;
pub mod instructions;
pub mod interest;
pub mod math;
pub mod state;

use anchor_lang::prelude::*;

pub use constants::*;
pub use instructions::*;
pub use state::*;

declare_id!("6gBfxzeukQPJfGkqCvBaDAiiPtVpetY5vRwPW8n3FheM");

#[program]
pub mod xasset_shorts {
    use super::*;

    pub fn init_pool(ctx: Context<InitPool>, params: Params) -> Result<()> {
        instructions::pool::handle_init_pool(ctx, params)
    }

    pub fn lend(ctx: Context<Lend>, amount: u64) -> Result<()> {
        instructions::pool::handle_lend(ctx, amount)
    }

    pub fn withdraw_lend(ctx: Context<WithdrawLend>, amount: u64) -> Result<()> {
        instructions::pool::handle_withdraw_lend(ctx, amount)
    }

    /// Once a Solana epoch: vests the lenders' yield into the claim's withdrawal value. Anyone may call it.
    pub fn settle_epoch(ctx: Context<SettleEpoch>) -> Result<()> {
        instructions::pool::handle_settle_epoch(ctx)
    }

    pub fn open_short(ctx: Context<OpenShort>, id: u64, amount: u64) -> Result<()> {
        instructions::shorts::handle_open_short(ctx, id, amount)
    }

    pub fn request_close(ctx: Context<RequestClose>) -> Result<()> {
        instructions::shorts::handle_request_close(ctx)
    }

    pub fn settle_close(ctx: Context<SettleClose>) -> Result<()> {
        instructions::shorts::handle_settle_close(ctx)
    }

    /// Buy the whole debt back from the owner in this instruction, then pay them out.
    pub fn close_now(ctx: Context<CloseNow>) -> Result<()> {
        instructions::shorts::handle_close_now(ctx)
    }

    /// Buy the whole debt on Hylo's swap in this instruction, then pay the owner out.
    pub fn close_on_hylo(ctx: Context<CloseOnHylo>) -> Result<()> {
        instructions::shorts::handle_close_on_hylo(ctx)
    }

    /// End a wiped short whose reserve is spent: the debt left is written off the lenders' claim.
    pub fn write_off(ctx: Context<WriteOff>) -> Result<()> {
        instructions::shorts::handle_write_off(ctx)
    }

    /// Mint a lender claim by bringing hyUSD, matched to a short that wants dollars.
    pub fn lend_stable(ctx: Context<LendStable>, amount: u64) -> Result<()> {
        instructions::pool::handle_lend_stable(ctx, amount)
    }

    /// Give up yxSOL for USDC from the book's reserve while the book is over its target (01 §92).
    pub fn withdraw_stable(ctx: Context<WithdrawStable>, amount: u64) -> Result<()> {
        instructions::pool::handle_withdraw_stable(ctx, amount)
    }

    /// Deposit surplus hyUSD into Hylo's Earn Pool. Zero deposits whatever is above the cash slice.
    pub fn earn_deposit(ctx: Context<EarnDeposit>, amount: u64) -> Result<()> {
        instructions::earn::handle_earn_deposit(ctx, amount)
    }

    /// Once an epoch, after Hylo's own harvest: books the Earn Pool's rise as lenders' yield.
    pub fn harvest(ctx: Context<Harvest>) -> Result<()> {
        instructions::earn::handle_harvest(ctx)
    }

    /// Turns the lenders' harvested hyUSD into xAsset through a short on its buy route.
    pub fn convert_harvest(ctx: Context<ConvertHarvest>) -> Result<()> {
        instructions::pool::handle_convert_harvest(ctx)
    }

    pub fn poke(ctx: Context<Poke>) -> Result<()> {
        instructions::routes::handle_poke(ctx)
    }

    pub fn fill_buy_route(ctx: Context<FillRoute>, max_xasset: u64, limit_price_e9: u64) -> Result<()> {
        instructions::routes::handle_fill_buy_route(ctx, max_xasset, limit_price_e9)
    }

    pub fn fill_sell_route(ctx: Context<FillRoute>, max_xasset: u64, limit_price_e9: u64) -> Result<()> {
        instructions::routes::handle_fill_sell_route(ctx, max_xasset, limit_price_e9)
    }

    pub fn net(ctx: Context<Net>, max_xasset: u64) -> Result<()> {
        instructions::routes::handle_net(ctx, max_xasset)
    }

    pub fn rebalance_on_hylo(ctx: Context<RebalanceOnHylo>, max_amount: u64) -> Result<()> {
        instructions::hylo_swap::handle_rebalance_on_hylo(ctx, max_amount)
    }

    // Shares in an rxSOL and the marketplace for them (instructions/shares.rs, research/01 §36).
    pub fn add_to_short(ctx: Context<AddToShort>, amount: u64) -> Result<()> {
        instructions::shares::handle_add_to_short(ctx, amount)
    }

    pub fn take_out(ctx: Context<TakeOut>, shares: u64) -> Result<()> {
        instructions::shares::handle_take_out(ctx, shares)
    }

    pub fn list_shares(ctx: Context<ListShares>, shares: u64, price_e9: u64) -> Result<()> {
        instructions::shares::handle_list_shares(ctx, shares, price_e9)
    }

    pub fn cancel_listing(ctx: Context<CancelListing>) -> Result<()> {
        instructions::shares::handle_cancel_listing(ctx)
    }

    pub fn buy_listed(ctx: Context<BuyListed>, shares: u64, max_price_e9: u64) -> Result<()> {
        instructions::shares::handle_buy_listed(ctx, shares, max_price_e9)
    }

    pub fn set_params(ctx: Context<AdminOnly>, params: Params) -> Result<()> {
        instructions::admin::handle_set_params(ctx, params)
    }

    pub fn set_controls(ctx: Context<AdminOnly>, hylo_mode: u8, shorts_paused: bool, lending_paused: bool, reserve_cap: u64) -> Result<()> {
        instructions::admin::handle_set_controls(ctx, hylo_mode, shorts_paused, lending_paused, reserve_cap)
    }

    pub fn set_redeem_cap(ctx: Context<AdminOnly>, cap: u64) -> Result<()> {
        instructions::admin::handle_set_redeem_cap(ctx, cap)
    }

    pub fn set_borrow_rate(ctx: Context<SetBorrowRate>, base_bps: u32, mult_bps: u32) -> Result<()> {
        instructions::admin::handle_set_borrow_rate(ctx, base_bps, mult_bps)
    }

    pub fn propose_admin(ctx: Context<AdminOnly>, new_admin: Pubkey) -> Result<()> {
        instructions::admin::handle_propose_admin(ctx, new_admin)
    }

    pub fn accept_admin(ctx: Context<AcceptAdmin>) -> Result<()> {
        instructions::admin::handle_accept_admin(ctx)
    }

    /// The admin's choice to help lenders with a loss: from the protocol's kept fees into the
    /// lenders' harvest. Never called on its own (research/01 §82).
    pub fn cover_loss(ctx: Context<AdminOnly>, amount: u64) -> Result<()> {
        instructions::admin::handle_cover_loss(ctx, amount)
    }

    /// The same, with new USDC from the admin's wallet.
    pub fn cover_loss_deposit(ctx: Context<CoverLossDeposit>, amount: u64) -> Result<()> {
        instructions::admin::handle_cover_loss_deposit(ctx, amount)
    }
}
