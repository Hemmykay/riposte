# Demo: the scaffold on a surfpool mainnet fork

Everything runs on a local fork. Nothing is sent to mainnet and no real wallet is used:
the wallets are throwaway keys in `demo/.keys/` (git-ignored), funded with surfpool cheatcodes.

Needs: surfpool 1.2, Anchor CLI 1.0.2, Solana CLI 3.1, Node 18+. No npm packages.

Run from `xasset-shorts/`, one step at a time:

```bash
anchor build --no-idl
```

```bash
surfpool start --network mainnet --no-tui --no-deploy --no-studio --disable-instruction-profiling --airdrop-keypair-path demo/.keys/payer.json --log-path demo/out/surfpool-logs
```

```bash
node demo/run.mjs
```

Stop surfpool when the run ends (Ctrl-C in its terminal). Each run needs a fresh fork.

The app's surfpool copies mainnet through a local proxy (`backend/rpcproxy.mjs`, 127.0.0.1:8896) that sends each read to the first mainnet RPC that answers: Helius (from `HELIUS_API_KEY`, `HELIUS_RPC_URL`, or the Solana CLI config), then the RPCs in `XS_RPC_URLS` and in `~/.config/riposte/rpcs.json` (more Helius URLs, then the OrbitFlare backup). No key is on a command line or stored in this folder. See `../../research/09-scaffold-and-surfpool.md` §25. The command above is the public-RPC fallback. A wallet still uses `http://127.0.0.1:8899`. `demo/hylo-live.mjs` decodes the same accounts straight from Helius.

- Keep `--airdrop-keypair-path demo/.keys/payer.json` on the surfpool command: without it surfpool reads the machine's default Solana wallet file.
- On a fresh copy of this folder, run `node demo/run.mjs` once before starting surfpool. It creates the throwaway keys and stops, because no fork is running yet.
- `sample-run.txt` and `sample-run.json` are a recorded run (7 Dec 2026). What it shows is written up in `../../research/09-scaffold-and-surfpool.md`.

- `run.mjs` deploys the program to the fork, creates the pool and plays three acts
  (open, squeeze, close). It prints every trade and writes `demo/out/run.txt` and `run.json`.
- `probe-hylo.mjs` calls Hylo's own swap from a plain wallet on both sides of Hylo's 150% line.
  It shows Hylo refusing the closed direction.
- `interface.mjs` is the program's interface (accounts and flags per instruction), written by hand:
  `anchor build` can't generate the IDL with the lean anchor-spl features the program uses.
- `lib.mjs` is a small Solana client (keys, transactions, RPC). `hylo.mjs` holds Hylo's addresses,
  the swap instruction and the oracle rewrite.

Two things the fork needs that mainnet doesn't:

1. **The price account is rewritten before every transaction.** The fork's copy of Pyth's SOL/USD
   account stops updating, and Hylo (and this program) refuse a price older than 10 seconds.
   The demo writes the scenario's SOL price and the fork's current time into the same account.
2. **Time is moved with `surfnet_timeTravel`** to let a route's price walk (9 minutes in two places).
