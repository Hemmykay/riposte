use anchor_lang::prelude::*;

/// Hylo's exchange program (mainnet).
pub const HYLO_PROGRAM_ID: Pubkey = pubkey!("HYEXCHtHkBagdStcJCp3xbbb9B7sdMdWXFNj6mdsG4hn");
/// Pyth's price receiver program, owner of the price account Hylo reads.
pub const PYTH_RECEIVER_ID: Pubkey = pubkey!("rec2HHDDnjLfj4kE7VyEtFA1HPGQLK33259532cRyHp");

pub const POOL_SEED: &[u8] = b"pool";
pub const VAULT_AUTH_SEED: &[u8] = b"vault_auth";
pub const LENDER_SEED: &[u8] = b"lender";
pub const SHORT_SEED: &[u8] = b"short";
pub const STAKE_SEED: &[u8] = b"stake";
pub const LISTING_SEED: &[u8] = b"listing";

/// Leverage and fees are kept at 4 decimals (28_800 = 2.88x, 100 = 1%).
pub const E4: u128 = 10_000;
/// Prices, NAVs and ratios are kept at 9 decimals, as Hylo keeps them.
/// hyUSD and the xAssets both have 6 decimals, so an NAV in dollars per token
/// is also hyUSD atoms per xAsset atom.
pub const E9: u128 = 1_000_000_000;

/// Smallest short: 1 hyUSD.
pub const MIN_SHORT_DEPOSIT: u64 = 1_000_000;
/// Shares of each book that nobody owns, kept back from its first deposit: 0.10 hyUSD.
/// No holder can ever hold every share, so the book never closes on one holder's say,
/// and the last real holder can still take everything out.
pub const DEAD_SHARES: u64 = 100_000;

/// A same-transaction close pays this over NAV for xSOL when Hylo's swap that
/// buys xSOL is closed. 110 bps is the measured mint path (research/08, research/01 §16).
pub const MINT_CLOSE_BPS: u128 = 110;

/// Hylo's Earn Pool program (mainnet, not the shadow deployment).
pub const EARN_POOL_PROGRAM_ID: Pubkey = pubkey!("HysTabVUfmQBFcmzu1ctRd1Y1fxd66RBpboy1bmtDSQQ");
/// The protocol's cut of each Earn Pool harvest, like the `fee` in Hylo's `YieldHarvestConfig`
/// (research/03 §3: the protocol takes 5%). The rest goes to lenders.
pub const HARVEST_FEE_BPS: u128 = 500;
/// The Earn Pool's price (hyUSD per sHYUSD) is kept at 12 decimals.
pub const E12: u128 = 1_000_000_000_000;
/// The most one fill or charge may lift a yxSOL's withdrawal value at once, in bps of it
/// (research/01 §124). Under the cheapest way in and out (lend xAsset free, withdraw 0.3%), so a
/// lender who joins just before a fill and leaves just after loses on it. Any more waits for the vest.
pub const INSTANT_VEST_MAX_BPS: u128 = 10;
/// Room a fill leaves in a short's reserve for Hylo's 0.1% Earn withdrawal fee and its rounding,
/// so a short that spends its whole reserve can still pay the fee on the sHYUSD it sells.
pub const EARN_COST_BPS: u128 = 10;
pub const EARN_COST_ATOMS: u64 = 16;
/// A wiped short with less reserve than this left may be written off. The rest goes to lenders.
pub const WIPE_DUST: u64 = MIN_SHORT_DEPOSIT;

/// Share of `Pool::reserve` that stays as hyUSD. The middle of the 10–20% band in research/03.
pub const CASH_SLICE_BPS: u128 = 1_500;

/// Addresses derived from Hylo's own seeds (demo/lib.mjs `findPda`, the same formulas as hylo-idl pda.rs).
/// sHYUSD is what the Earn Pool code calls the token the docs name eHYUSD.
/// USDC (mainnet). The reserve's stable when a pool is made with it (research/01 §47).
pub const USDC_MINT: Pubkey = pubkey!("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");
/// Pyth's Solana receiver program, owner of Pyth's sponsored price accounts (research/01 §53).
pub const PYTH_PUSH_RECEIVER_ID: Pubkey = pubkey!("rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ");
/// Pyth's USDC/USD price account on Solana: the sponsored push feed, shard 0. Anyone can read it; no key.
pub const USDC_USD_PRICE: Pubkey = pubkey!("Dpw1EAVrSB1ibxiDQyTAW6Zip3J4Btk2x4SgApQCeFbX");
/// Pyth's USDC/USD feed id, which the account above must carry.
pub const USDC_USD_FEED_ID: [u8; 32] = [
    0xea, 0xa0, 0x20, 0xc6, 0x1c, 0xc4, 0x79, 0x71, 0x28, 0x13, 0x46, 0x1c, 0xe1, 0x53, 0x89, 0x4a,
    0x96, 0xa6, 0xc0, 0x0b, 0x21, 0xed, 0x0c, 0xfc, 0x27, 0x98, 0xd1, 0xf9, 0xa9, 0xe9, 0xc9, 0x4a,
];
/// A USDC price older than this is refused, as is one whose confidence is wider than 1% of it.
pub const USDC_PRICE_MAX_AGE_SECS: i64 = 120;
pub const USDC_PRICE_MAX_CONF_BPS: u128 = 100;
pub const HYUSD_MINT: Pubkey = pubkey!("5YMkXAYccHSGnHn9nob9xEvv6Pvka9DZWH7nTbotTu9E");
pub const SHYUSD_MINT: Pubkey = pubkey!("HnnGv3HrSqjRpgdFmx7vQGjntNEoex1SU4e9Lxcxuihz");
pub const EARN_POOL_CONFIG: Pubkey = pubkey!("2jk7miWrsTbt5hUSaCXPkEQPvuUMgbFLpgMzMQw3Z6ar");
pub const EARN_POOL_AUTH: Pubkey = pubkey!("5YrRAQag9BbJkauDtJkd1vsTquXT6N46oU8rJ66GDxHd");
pub const SHYUSD_AUTH: Pubkey = pubkey!("5YWerkcqAXTSCzKC1X52BXtfv2aoNCB6wzv7wEXuGWpq");
pub const EARN_HYUSD_POOL: Pubkey = pubkey!("EqozKyMj7FVnLHc2cJj3VC25aBr4AhVh1cGM2WDajGe9");
pub const EARN_EVENT_AUTH: Pubkey = pubkey!("8fjUWoZTb8ox8JFRJTb7WznL1V8oJT9o21kQKHJzbTS8");
pub const HYUSD_FEE_AUTH: Pubkey = pubkey!("3HT6dD6APJh89XJs9rkn3BmsvkXE9jPG9dWJmUjWu6TS");
pub const HYUSD_FEE_VAULT: Pubkey = pubkey!("Hh8N3Fdauxgq1jjcKdzGBR3D8cdkpLZrFEVumL1tYQLp");
