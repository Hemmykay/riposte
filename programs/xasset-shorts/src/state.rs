use anchor_lang::prelude::*;

/// No route open: the short is inside its band.
pub const SIDE_NONE: u8 = 0;
/// Buy route: the short is under-levered. The pool lends out idle xAsset and sells it for hyUSD.
pub const SIDE_BUY: u8 = 1;
/// Sell route: the short is over-levered or closing. The pool buys xAsset back with the short's hyUSD.
pub const SIDE_SELL: u8 = 2;

/// The leverage band on SOL, copied from Hylo's leverage at its own collateral-ratio
/// edges (research/01 §15, research/04 §13). A new short is opened at `target`.
/// After that, nothing trades between the buy trigger and the sell trigger, and a
/// route fills back to the edge it crossed. The outers are where each route pays
/// its full spread at once.
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, InitSpace)]
pub struct Params {
    /// Where a new short is opened. 30_000 = 3.00x on SOL.
    pub target_lev_e4: u32,
    /// Sell route opens at or over this. 38_571 = 3.857x, Hylo's 135% edge.
    pub sell_trigger_lev_e4: u32,
    /// Buy route opens at or under this, once the short has been opened. 25_385 = 2.538x, Hylo's 165% edge.
    pub buy_trigger_lev_e4: u32,
    /// Sell route pays its full premium at this leverage. 60_000 = 6x, Hylo's 120% edge.
    pub sell_outer_lev_e4: u32,
    /// Sell route bid against NAV, in bps, at the sell trigger and at the outer bound. -10 then
    /// +110 (research/13 §5): 10 bps in the pool's favour at the edge, as Hylo opens its own.
    pub sell_start_bps: i16,
    pub sell_end_bps: i16,
    /// Buy route ask against NAV, in bps, at the buy trigger and at the outer bound. +10 then -10.
    pub buy_start_bps: i16,
    pub buy_end_bps: i16,
    /// The sell route's knee: its bid at this leverage, between the trigger and the outer bound.
    /// 5_000 = 5.000x (3 decimals, to fit the slot the unused `ramp_secs` held) and +20 bps:
    /// Hylo's own slope up to 5x, then the last stretch up to what minting xSOL costs. 0 = no knee.
    pub sell_knee_lev_e3: u16,
    pub sell_knee_bps: i16,
    /// Buy route pays its full discount at this leverage. 23_333 = 2.333x, Hylo's 175% edge.
    pub buy_outer_lev_e4: u32,
}

impl Params {
    pub fn is_valid(&self) -> bool {
        let bps = [self.sell_start_bps, self.sell_end_bps, self.buy_start_bps, self.buy_end_bps];
        self.buy_outer_lev_e4 > 0
            && self.buy_outer_lev_e4 < self.buy_trigger_lev_e4
            && self.buy_trigger_lev_e4 < self.target_lev_e4
            && self.target_lev_e4 < self.sell_trigger_lev_e4
            && self.sell_trigger_lev_e4 < self.sell_outer_lev_e4
            && self.sell_start_bps <= self.sell_end_bps
            && self.buy_start_bps >= self.buy_end_bps
            && bps.iter().all(|b| (-2_000..=2_000).contains(b))
            && (self.sell_knee_lev_e3 == 0
                || (self.sell_knee_lev_e3 as u32 * 10 > self.sell_trigger_lev_e4
                    && (self.sell_knee_lev_e3 as u32 * 10) < self.sell_outer_lev_e4
                    && self.sell_start_bps <= self.sell_knee_bps
                    && self.sell_knee_bps <= self.sell_end_bps))
            // A fill aims 0.1% inside the edge it crossed (math::aim_e4); that aim must stay inside the band.
            && self.buy_trigger_lev_e4 + self.buy_trigger_lev_e4 / 1_000 < self.target_lev_e4
            && self.sell_trigger_lev_e4 - self.sell_trigger_lev_e4 / 1_000 > self.target_lev_e4
    }
}

/// How the pool may use Hylo's own swap (`Pool::hylo_mode`).
/// Only when Hylo's price is at least as good as the route's own price at that moment.
pub const HYLO_WHEN_BETTER: u8 = 0;
/// As above, and a short's owner may send their own short to Hylo at once.
pub const HYLO_OWNER_FAST: u8 = 1;
/// Whenever Hylo's swap is open in the needed direction, for anyone.
pub const HYLO_FIRST: u8 = 2;

/// One pool per xAsset. Lenders deposit the xAsset; every short borrows from it.
#[account]
#[derive(InitSpace)]
pub struct Pool {
    pub admin: Pubkey,
    pub xasset_mint: Pubkey,
    pub stable_mint: Pubkey,
    /// Hylo's state account, the source of the xAsset's NAV and of Hylo's swap state.
    pub hylo_state: Pubkey,
    /// The price account Hylo itself reads, copied from Hylo's state at creation.
    pub oracle: Pubkey,
    pub xasset_vault: Pubkey,
    pub stable_vault: Pubkey,
    /// xAsset owed to lenders.
    pub lent: u64,
    /// xAsset waiting in the vault. `idle + debt = lent`.
    pub idle: u64,
    /// xAsset borrowed by all shorts.
    pub debt: u64,
    /// hyUSD held for all shorts.
    pub reserve: u64,
    pub params: Params,
    pub bump: u8,
    pub vault_auth_bump: u8,
    // Set by the admin (instructions/admin.rs). New fields go after the ones above.
    /// HYLO_WHEN_BETTER, HYLO_OWNER_FAST or HYLO_FIRST.
    pub hylo_mode: u8,
    /// No new shorts. Closing a short always works.
    pub shorts_paused: bool,
    /// No new lending. Withdrawing always works.
    pub lending_paused: bool,
    /// Most hyUSD the pool may hold for shorts when a new one opens. 0 = no cap.
    pub reserve_cap: u64,
    /// Named by `propose_admin`; becomes the admin when it signs `accept_admin`.
    pub pending_admin: Pubkey,
    /// xAsset sitting in the vault that no lender is owed. Deposit and withdrawal fees.
    /// The vault holds `idle + fee_xasset`.
    pub fee_xasset: u64,
    /// hyUSD sent into Hylo's Earn Pool and not brought back. For display only.
    pub earn_principal: u64,
    /// xAsset written off from wiped shorts, all time. For display only.
    ///
    /// Lenders own `idle + debt`, shared over `lent` claims, so one claim is worth
    /// `(idle + debt) / lent` xAsset. A write-off lowers `debt` and the claim is worth less.
    /// A harvest raises `debt` without adding claims and the claim is worth more.
    pub bad_debt: u64,
    /// The Earn Pool's price, hyUSD per sHYUSD at 12 decimals, at the last harvest. Never lowered:
    /// after a fall (Hylo burns Earn Pool hyUSD in a depeg) yield refills the gap before it is paid.
    /// The pool books each sHYUSD at this price:
    /// `stable_vault + sHYUSD * earn_nav = reserve + harvest_hyusd + fee_hyusd + backstop_hyusd`.
    pub earn_nav_e12: u64,
    /// The Solana epoch of that price. One harvest per epoch, as Hylo harvests its LSTs.
    pub earn_epoch: u64,
    /// Harvested hyUSD that belongs to lenders and has not been turned into xAsset yet.
    pub harvest_hyusd: u64,
    /// The protocol's cut of the harvests, in hyUSD.
    pub fee_hyusd: u64,
    /// xAsset added to lenders by harvests, all time. For display only.
    pub harvested_xasset: u64,
    // The protocol's fees (fees.rs, research/01 §38).
    /// The old automatic lender backstop, gone since research/01 §82. Always 0 from this build: one
    /// left by an older build joins `fee_hyusd` at the next fee or cover.
    pub backstop_hyusd: u64,
    /// USDC the admin has chosen to pay lenders for losses (`cover_loss`), all time. For display
    /// only. (Before research/01 §82 this field counted the backstop's payments.)
    pub covered_hyusd: u64,
    /// All the protocol's income, all time. For display only.
    pub protocol_income: u64,
    /// Opening fees paid to lenders while xAsset was scarce, all time. For display only.
    pub lender_fees: u64,
    // One pooled rxSOL (research/01 §45). Every holder owns shares of one short, the book.
    /// The live book: every deposit goes into it. Default until the first deposit, and again
    /// after a wiped book is written off. A book that is closing is replaced by the next deposit.
    pub book: Pubkey,
    /// Books opened so far. The next book's id.
    pub book_count: u64,
    // The borrow rate (interest.rs, research/01 §47).
    /// This pool's base borrow rate, yearly, in bps (interest.rs, research/01 §52).
    pub rate_base_bps: u32,
    /// When the book was last charged. 0 until the first book opens.
    pub accrued_at: i64,
    /// USDC charged as borrow interest, all time. For display only.
    pub interest_paid: u64,
    /// The multiplier's ceiling on the base rate, in bps of 1x: 20,000 = 2x (research/01 §52).
    pub rate_mult_bps: u32,
    /// Held the utilisation curve's kink and maximum (01 §51). Unused, kept so the layout does not move.
    pub rate_spare: [u32; 2],
    // Epoch settlement (research/01 §74), as Hylo's Earn Pool compounds eHYUSD at the end of each epoch.
    /// The Solana epoch the lenders' yield last vested in.
    pub vest_epoch: u64,
    /// xAsset one claim pays on withdrawal, times 1e12, fixed when the yield vests: the claim's full
    /// value `(idle + debt + pot) / lent` at that moment. A withdrawal pays the lower of this and the
    /// full value now, so yield earned since the last vest stays with the lenders who remain until
    /// the next one, and a loss counts at once. A new claim pays the full value, pending yield included.
    pub vested_e12: u64,
    // The daily allowance for yxSOL leaving as xAsset (research/01 §103), as Hylo caps redemptions.
    /// Most USDC value of xAsset that may leave in one day when idle xAsset is short: 0 = no cap.
    /// In a day lenders may take max(this, idle xAsset over what the buy route needs).
    pub redeem_cap: u64,
    /// The day (unix time / 86,400) `redeem_used` counts for.
    pub redeem_day: i64,
    /// USDC value of xAsset withdrawn this day, less what was lent in.
    pub redeem_used: u64,
}

#[account]
#[derive(InitSpace)]
pub struct Lender {
    pub pool: Pubkey,
    pub owner: Pubkey,
    /// xAsset owed to this lender.
    pub amount: u64,
    pub bump: u8,
}

/// One person's short: its own hyUSD reserve, its own xAsset debt, its own leverage.
#[account]
#[derive(InitSpace)]
pub struct Short {
    pub pool: Pubkey,
    pub owner: Pubkey,
    pub id: u64,
    /// hyUSD: the deposit plus the proceeds of every xAsset sold for this short.
    pub reserve: u64,
    /// xAsset this short owes the lenders.
    pub debt: u64,
    /// hyUSD the owner put in.
    pub deposited: u64,
    /// Set by the owner's close, or by the program once the reserve no longer covers the debt.
    /// Either way the sell route buys the whole debt back at its last price.
    pub closing: bool,
    /// SIDE_NONE, SIDE_BUY or SIDE_SELL.
    pub route_side: u8,
    /// When the open route opened; its price walks from this moment.
    pub route_since: i64,
    pub bump: u8,
    /// Set once the short has been brought up to its open target. Until then the
    /// buy route aims at the target. After that, routes aim at the edge they crossed.
    /// Cleared again when someone adds hyUSD and leverage falls under the target.
    pub banded: bool,
    /// Shares in this short (`Stake`), 6 decimals. The first deposit is one share per hyUSD;
    /// later ones buy shares at the short's value (reserve minus debt at NAV).
    pub shares: u64,
    /// Set when a holder takes part out: the payout leaves the debt with fewer holders, so the
    /// sell route buys it back down to the target at its last price, paid from the short (the
    /// holder who left paid for it in the exit fee). Cleared once the short is back at the target.
    pub trim: bool,
}

/// One holder's shares in one short. The short's creator gets one on open; anyone else gets
/// one by adding hyUSD to the short or by buying listed shares (owner, 8 Dec, research/01 §36).
#[account]
#[derive(InitSpace)]
pub struct Stake {
    pub short: Pubkey,
    pub holder: Pubkey,
    pub shares: u64,
    /// hyUSD this holder paid for the shares still held, for their profit and loss.
    pub paid: u64,
    pub bump: u8,
}

/// Shares a holder offers to others at a fixed price. The shares leave the seller's stake
/// while listed; a buyer pays the seller directly in hyUSD. One listing per seller and short.
#[account]
#[derive(InitSpace)]
pub struct Listing {
    pub short: Pubkey,
    pub seller: Pubkey,
    pub shares: u64,
    /// hyUSD atoms per share atom, times 1e9 (1e9 = one hyUSD a share).
    pub price_e9: u64,
    /// What the seller paid for the listed shares, carried to the buyer's `paid` pro rata.
    pub paid: u64,
    pub listed_at: i64,
    pub bump: u8,
}
