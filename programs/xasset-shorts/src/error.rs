use anchor_lang::prelude::*;

#[error_code]
pub enum ShortsError {
    #[msg("Parameters are out of order or out of range")]
    BadParams,
    #[msg("Not Hylo's state account")]
    BadHyloAccount,
    #[msg("Hylo's mints do not match this pool")]
    MintMismatch,
    #[msg("Not the price account Hylo uses")]
    BadOracle,
    #[msg("Price is stale, unverified or too uncertain (same checks as Hylo)")]
    OracleRejected,
    #[msg("Hylo is paused or its collateral cache is from an earlier epoch")]
    HyloNotReady,
    #[msg("Hylo is depegged: the xAsset has no value to price a route from")]
    HyloDepegged,
    #[msg("Amount is zero or too small")]
    AmountTooSmall,
    #[msg("Not enough idle xAsset in the lender pool")]
    NotEnoughIdle,
    #[msg("This short has no route open on that side")]
    RouteClosed,
    #[msg("Nothing left to fill on this route")]
    NothingToFill,
    #[msg("The route's price is past the filler's limit")]
    PriceLimit,
    #[msg("Hylo's swap is closed in the direction this short needs")]
    HyloSwapClosed,
    #[msg("The route's own price has not reached Hylo's price yet, so the route is still the better option")]
    RouteStillBetter,
    #[msg("Hylo's swap came out worse than the route's price")]
    HyloWorseThanRoute,
    #[msg("Wrong accounts for Hylo's swap")]
    BadHyloAccounts,
    #[msg("The short still owes xAsset")]
    DebtOutstanding,
    #[msg("The two shorts must be different")]
    SameShort,
    #[msg("Arithmetic overflow")]
    Math,
    #[msg("Paused by the admin")]
    Paused,
    #[msg("The cap on hyUSD held for shorts is reached")]
    CapReached,
    #[msg("Only the pool's admin can do this")]
    NotAdmin,
    #[msg("The close cannot pay for the xSOL it still owes")]
    CantCover,
    #[msg("That door is shut. The pool is not short of what this deposit brings")]
    DoorShut,
    #[msg("The Earn Pool cannot cover the hyUSD this trade needs")]
    EarnShort,
    #[msg("Wrong accounts for Hylo's Earn Pool")]
    BadEarnAccounts,
    #[msg("The short is not wiped: its reserve still covers its debt")]
    NotWiped,
    #[msg("The wiped short's reserve can still buy part of its debt back on the sell route")]
    ReserveLeft,
    #[msg("Hylo has not harvested its yield for this epoch yet")]
    HyloNotHarvested,
    #[msg("The Earn Pool yield was already harvested this epoch")]
    AlreadyHarvested,
    #[msg("Harvest the Earn Pool for this epoch first")]
    HarvestFirst,
    #[msg("Only a holder of every share of this rxSOL can close all of it. Take your part out instead")]
    NotAllShares,
    #[msg("Not that many shares")]
    NotEnoughShares,
    #[msg("This rxSOL is closing or wiped")]
    ShortClosing,
    #[msg("Taking every share out is a full close")]
    UseClose,
    #[msg("You can't buy your own listing")]
    OwnListing,
    #[msg("This is not the pool's live book")]
    NotTheBook,
    #[msg("The pool already has a live book: add to it")]
    BookLive,
    #[msg("This sale would leave the book over its outer leverage: sell in parts")]
    SellInParts,
    #[msg("This epoch's yield has already vested")]
    AlreadyVested,
    #[msg("That is more than this pot holds")]
    CoverTooLarge,
    #[msg("Today's allowance for taking xSOL out is used up. Withdraw less, take USDC, or try tomorrow")]
    RedeemCap,
}
