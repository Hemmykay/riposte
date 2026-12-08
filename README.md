# Riposte

**Demo video:** [media/riposte-demo.mp4](media/riposte-demo.mp4) (1:31)

The other side of Hylo. Short SOL at xSOL's own leverage, liquidation resistant.

Hylo's xSOL is a leveraged long on SOL. Riposte is its mirror:
- **Shorters** hold rxSOL, which rises when SOL falls, at about the leverage xSOL carries.
- **Lenders** deposit xSOL or USDC and hold yxSOL. They earn a borrow rate and the charges from rebalancing.

## How it works

- **No one closes a short out.** A short is wiped only by a jump past its book's wipe line.
- **The book stays near a 3x target.** When it drifts out of its band, a posted route brings it back.
  - The pool never market buys or sells.
- **Rebalances are settled against lenders.** Every rebalance settles against lenders at NAV.
  - A new book's first fill is charged up front to lenders.
  - Lenders' USDC then takes the book to the 3x target.
- **The reserve is USDC,** priced with Pyth on chain.
- **Losses count at once; gains wait.** A loss lowers the lenders' payout straight away. Gains vest at the epoch's end.

## What's here

| Folder | Contents |
|---|---|
| `programs/xasset-shorts/` | Anchor program: open/close shorts, lend in xSOL or USDC, exits, rebalancing routes, epoch settlement, write-off |
| `backend/` | Bun server for the app. It runs a surfpool fork of mainnet and a keeper that settles epochs and fills routes. |
| `frontend/` | The app: trade rxSOL, lend for yxSOL, analytics |
| `demo/` | Scripted runs against Hylo's real program on the fork, an adversarial test and a sample run |

## Run it

Build with `anchor build --no-idl`, then see `demo/README.md`.

Everything runs on a local surfpool fork of mainnet, using throwaway keys only. Nothing is deployed to devnet or mainnet.

Built for the Solana hackathon, Perps and Prediction Markets track, 7–8 Dec 2026.
