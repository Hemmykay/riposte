// The program's interface, written by hand in the shape of an Anchor IDL.
// `anchor build` can't generate the IDL with the lean anchor-spl features this
// program uses (see programs/xasset-shorts/Cargo.toml), so the account order and
// flags below mirror the `#[derive(Accounts)]` structs in src/instructions/*.rs.
// Flags: w = writable, s = signer. Discriminators are Anchor's sha256("global:<name>")[..8].
import { createHash } from 'node:crypto';

const disc = name => [...createHash('sha256').update('global:' + name).digest().subarray(0, 8)];
const acc = spec => spec.trim().split(/\s+/).map(s => { const [name, flags = ''] = s.split(':'); return { name, writable: flags.includes('w'), signer: flags.includes('s') }; });
const FILL = 'filler:s pool:w short:w vault_auth:w filler_xasset:w filler_stable:w xasset_vault:w stable_vault:w hylo_state oracle usdc_oracle xasset_mint token_program';

export const idl = {
  address: '6gBfxzeukQPJfGkqCvBaDAiiPtVpetY5vRwPW8n3FheM',
  instructions: [
    // args: Params { target_lev_e4 u32, sell_trigger_lev_e4 u32, buy_trigger_lev_e4 u32, sell_outer_lev_e4 u32,
    //                sell_start_bps i16, sell_end_bps i16, buy_start_bps i16, buy_end_bps i16, ramp_secs u32 (not used),
    //                buy_outer_lev_e4 u32 }
    ['init_pool', 'admin:ws pool:w vault_auth xasset_mint stable_mint xasset_vault:w stable_vault:w hylo_state token_program associated_token_program system_program'],
    ['lend', 'owner:ws pool:w lender:w owner_xasset:w xasset_vault:w token_program system_program hylo_state oracle usdc_oracle xasset_mint book:w'],                 // amount u64
    ['withdraw_lend', 'owner:s pool:w lender:w vault_auth owner_xasset:w xasset_vault:w token_program hylo_state oracle usdc_oracle xasset_mint book:w'],             // amount u64
    // Anyone, once a Solana epoch: vests the lenders' yield into what a claim pays out (research/01 §72).
    ['settle_epoch', 'pool:w hylo_state oracle usdc_oracle xasset_mint'],
    // Opens the pool's book (research/01 §45). prev_book: the pool's book, or the pool itself when it has none.
    ['open_short', 'owner:ws pool:w short:w stake:w owner_stable:w stable_vault:w prev_book hylo_state oracle usdc_oracle xasset_mint token_program system_program'],  // id u64, amount u64
    // The closer must hold every share (its stake); `owner` is that holder, not always the creator.
    ['request_close', 'owner:s short:w stake'],
    // + Hylo Earn Pool's 14 withdraw accounts when the payout exceeds the hyUSD in the vault
    ['settle_close', 'owner:ws pool:w short:w stake:w vault_auth:w owner_stable:w stable_vault:w token_program'],
    // + the same 14 withdraw accounts
    ['close_now', 'owner:ws pool:w short:w stake:w vault_auth:w owner_xasset:w owner_stable:w xasset_vault:w stable_vault:w hylo_state oracle usdc_oracle xasset_mint token_program'],
    // Anyone. A wiped short whose reserve is spent: the debt left is written off the lenders' claim.
    ['write_off', 'pool:w short:w owner:w hylo_state oracle usdc_oracle xasset_mint'],
    ['close_on_hylo', 'owner:ws pool:w short:w stake:w vault_auth:w xasset_vault:w stable_vault:w hylo_state oracle usdc_oracle xasset_mint owner_stable:w token_program'],
    ['lend_stable', 'owner:ws pool:w lender:w short:w owner_stable:w stable_vault:w hylo_state oracle usdc_oracle xasset_mint token_program system_program'],
    ['withdraw_stable', 'owner:s pool:w lender:w short:w vault_auth owner_stable:w stable_vault:w hylo_state oracle usdc_oracle xasset_mint token_program'],   // amount u64
    // amount u64. Zero deposits whatever hyUSD is above the 15% cash slice.
    // + Hylo Earn Pool's 13 user_deposit accounts, user = vault_auth
    ['earn_deposit', 'caller:ws pool:w vault_auth:w stable_vault:w shyusd_mint lp_vault:w token_program associated_token_program system_program'],
    // Anyone, once an epoch after Hylo's own harvest: the Earn Pool's rise, times the sHYUSD held, is booked as yield.
    ['harvest', 'pool:w vault_auth stable_vault shyusd_mint lp_vault earn_hyusd hylo_state'],
    // Anyone. Lenders' harvested hyUSD becomes debt of a short on its buy route, with no market trade.
    ['convert_harvest', 'pool:w short:w hylo_state oracle usdc_oracle xasset_mint'],
    ['poke', 'pool:w short:w hylo_state oracle usdc_oracle xasset_mint'],
    ['fill_buy_route', FILL],                                                                                         // max_xasset u64, limit_price_e9 u64
    ['fill_sell_route', FILL],                                                                                        // max_xasset u64, limit_price_e9 u64
    ['net', 'pool short_over:w short_under:w hylo_state oracle usdc_oracle xasset_mint'],                                         // max_xasset u64
    // + Hylo's 14 swap accounts, then Earn Pool's 14 withdraw accounts when the trade buys the xAsset
    // caller_stake: the caller's Stake; read only under HYLO_OWNER_FAST, where the caller must hold every share.
    ['rebalance_on_hylo', 'caller:s pool:w short:w vault_auth:w xasset_vault:w stable_vault:w hylo_state oracle usdc_oracle xasset_mint caller_stake'], // max_amount u64
    // Shares and the marketplace (instructions/shares.rs)
    ['add_to_short', 'holder:ws pool:w short:w stake:w holder_stable:w stable_vault:w hylo_state oracle usdc_oracle xasset_mint token_program system_program'], // amount u64
    // + Hylo Earn Pool's 14 withdraw accounts when the payout exceeds the hyUSD in the vault
    ['take_out', 'holder:ws pool:w short:w stake:w vault_auth:w holder_stable:w stable_vault:w hylo_state oracle usdc_oracle xasset_mint token_program'], // shares u64
    ['list_shares', 'seller:ws short stake:w listing:w system_program'],                                             // shares u64, price_e9 u64
    ['cancel_listing', 'seller:ws short stake:w listing:w'],
    ['buy_listed', 'buyer:ws pool:w short listing:w seller:w buyer_stake:w buyer_stable:w seller_stable:w stable_vault:w token_program system_program'], // shares u64, max_price_e9 u64
    // Admin (instructions/admin.rs)
    ['set_params', 'admin:s pool:w'],                                                                                // Params, as init_pool
    ['set_borrow_rate', 'admin:s pool:w book:w hylo_state oracle usdc_oracle xasset_mint'],                          // base_bps u32, mult_bps u32
    ['set_redeem_cap', 'admin:s pool:w'],                                                                            // cap u64 (USDC a day, 0 = none)
    ['set_controls', 'admin:s pool:w'],                                                                              // hylo_mode u8, shorts_paused bool, lending_paused bool, reserve_cap u64
    ['propose_admin', 'admin:s pool:w'],                                                                             // new_admin pubkey
    ['accept_admin', 'new_admin:s pool:w'],
    ['cover_loss', 'admin:s pool:w'],                                                                                // amount u64, from the protocol's kept fees
    ['cover_loss_deposit', 'admin:s pool:w admin_stable:w stable_vault:w token_program'],                            // amount u64
  ].map(([name, spec]) => ({ name, discriminator: disc(name), accounts: acc(spec) })),
  errors: ['BadParams', 'BadHyloAccount', 'MintMismatch', 'BadOracle', 'OracleRejected', 'HyloNotReady', 'HyloDepegged', 'AmountTooSmall', 'NotEnoughIdle', 'RouteClosed', 'NothingToFill', 'PriceLimit', 'HyloSwapClosed', 'RouteStillBetter', 'HyloWorseThanRoute', 'BadHyloAccounts', 'DebtOutstanding', 'SameShort', 'Math', 'Paused', 'CapReached', 'NotAdmin', 'CantCover', 'DoorShut', 'EarnShort', 'BadEarnAccounts', 'NotWiped', 'ReserveLeft', 'HyloNotHarvested', 'AlreadyHarvested', 'HarvestFirst', 'NotAllShares', 'NotEnoughShares', 'ShortClosing', 'UseClose', 'OwnListing', 'NotTheBook', 'BookLive', 'SellInParts', 'AlreadyVested', 'CoverTooLarge', 'RedeemCap'].map((name, i) => ({ code: 6000 + i, name })),
};
