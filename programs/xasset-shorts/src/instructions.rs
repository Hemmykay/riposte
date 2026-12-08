pub mod admin;
pub mod earn;
pub mod hylo_swap;
pub mod pool;
pub mod routes;
pub mod shares;
pub mod shorts;

pub use admin::*;
pub use earn::*;
pub use hylo_swap::*;
pub use pool::*;
pub use routes::*;
pub use shares::*;
pub use shorts::*;

use anchor_lang::prelude::*;
use anchor_spl::token::{self, Transfer};

use crate::constants::VAULT_AUTH_SEED;

/// Moves tokens out of a pool vault, signed by the pool's vault authority.
pub(crate) fn pay_from_vault<'info>(
    pool: Pubkey,
    vault_auth_bump: u8,
    vault_auth: AccountInfo<'info>,
    from: AccountInfo<'info>,
    to: AccountInfo<'info>,
    amount: u64,
) -> Result<()> {
    let seeds: &[&[u8]] = &[VAULT_AUTH_SEED, pool.as_ref(), &[vault_auth_bump]];
    token::transfer(
        CpiContext::new_with_signer(token::ID, Transfer { from, to, authority: vault_auth }, &[seeds]),
        amount,
    )
}

/// Moves tokens from a signer's account into a pool vault.
pub(crate) fn pay_into_vault<'info>(
    owner: AccountInfo<'info>,
    from: AccountInfo<'info>,
    to: AccountInfo<'info>,
    amount: u64,
) -> Result<()> {
    token::transfer(CpiContext::new(token::ID, Transfer { from, to, authority: owner }), amount)
}
