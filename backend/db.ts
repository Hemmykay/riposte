// Postgres: what the chain doesn't keep. Every prepared transaction, every fill, every closed
// short, the admin's settings and sign-ins, and the price history the chart draws.
// Bun's built-in Postgres client is used, so the backend has no packages to install.
// Token amounts are stored whole (atoms) as numeric and come back as strings.
import { SQL } from 'bun';
import { DATABASE_URL, DB_ADMIN_URL, DB_NAME } from './config.ts';

export let sql = null;

const MIGRATIONS = [
  `
  create table forks (
    id bigserial primary key,
    rpc text not null,
    program text not null,
    pool text,
    init_sig text,
    first_slot bigint,
    first_unix bigint,
    started_at timestamptz not null default now(),
    ended_at timestamptz
  );
  create table settings (
    key text primary key,
    value jsonb not null,
    updated_at timestamptz not null default now(),
    updated_by text
  );
  create table txs (
    id bigserial primary key,
    fork_id bigint not null references forks(id) on delete cascade,
    action text not null,
    wallet text not null,
    params jsonb not null,
    message text not null,
    status text not null default 'prepared',
    summary text,
    signature text,
    error_code text,
    error_message text,
    units integer,
    chain_unix bigint,
    created_at timestamptz not null default now(),
    expires_at timestamptz not null,
    sent_at timestamptz
  );
  create index txs_fork on txs (fork_id, id desc);
  create table shorts (
    fork_id bigint not null references forks(id) on delete cascade,
    address text not null,
    owner text not null,
    short_id bigint not null,
    deposited numeric(20,0) not null,
    status text not null default 'open',
    opened_unix bigint,
    close_requested_unix bigint,
    closed_unix bigint,
    payout numeric(20,0),
    deposit_token text,
    deposit_amount numeric(30,0),
    open_tx bigint,
    close_tx bigint,
    primary key (fork_id, address)
  );
  create index shorts_owner on shorts (fork_id, owner);
  create table fills (
    id bigserial primary key,
    fork_id bigint not null references forks(id) on delete cascade,
    tx_id bigint,
    kind text not null,
    short text,
    short_other text,
    filler text,
    xasset numeric(20,0) not null,
    stable numeric(20,0) not null,
    price_e9 numeric(30,0) not null,
    nav_e9 numeric(30,0) not null,
    bps integer not null,
    units integer,
    chain_unix bigint not null,
    created_at timestamptz not null default now()
  );
  create index fills_fork on fills (fork_id, id desc);
  create table events (
    id bigserial primary key,
    fork_id bigint not null references forks(id) on delete cascade,
    type text not null,
    wallet text,
    body text not null,
    data jsonb,
    tx_id bigint,
    chain_unix bigint,
    created_at timestamptz not null default now()
  );
  create index events_fork on events (fork_id, id desc);
  create table market_points (
    fork_id bigint not null references forks(id) on delete cascade,
    chain_unix bigint not null,
    sol double precision not null,
    nav double precision not null,
    cr double precision not null,
    lev double precision not null,
    primary key (fork_id, chain_unix)
  );
  create table price_history (
    asset text not null,
    ts timestamptz not null,
    price double precision not null,
    primary key (asset, ts)
  );
  create table admin_challenges (
    id bigserial primary key,
    wallet text not null,
    message text not null,
    expires_at timestamptz not null,
    used boolean not null default false,
    created_at timestamptz not null default now()
  );
  create table admin_sessions (
    token_hash text primary key,
    wallet text not null,
    created_at timestamptz not null default now(),
    expires_at timestamptz not null
  );
  create table admin_log (
    id bigserial primary key,
    fork_id bigint,
    wallet text not null,
    action text not null,
    detail jsonb,
    tx_id bigint,
    created_at timestamptz not null default now()
  );
  `,
  // 2: the pool's books once a minute, for the analytics charts (TVL, open interest).
  `
  create table pool_points (
    fork_id bigint not null references forks(id) on delete cascade,
    chain_unix bigint not null,
    nav double precision not null,
    idle double precision not null,
    debt double precision not null,
    lent double precision not null,
    cash double precision not null,
    earning double precision not null,
    claim double precision not null,
    shorts integer not null,
    primary key (fork_id, chain_unix)
  );
  create index events_cat on events (fork_id, (data->>'cat'));
  `,
  // 3: the shorts' hyUSD reserve, which is the open interest (owner, 8 Dec).
  `alter table pool_points add column reserve double precision`,
  // 4: a rebalance settles at NAV and the route's spread is the lenders' (owner, 8 Dec).
  //    xSOL atoms the lenders gained (negative: lost) on each fill; 0 when the short paid the spread.
  `alter table fills add column lenders numeric(20,0) not null default 0`,
  // 5: will our routes get filled, and by whom (owner, research/01 §132)? Read by the Grafana dashboard.
  //    xsol_flow: each change in xSOL's mainnet supply (people buying or selling it on Hylo).
  //    route_samples: once a minute, the open routes against what a filler could do elsewhere.
  //    filler_events: every fill and every pass of the filler, with why.
  `
  create table xsol_flow (
    id bigserial primary key,
    at timestamptz not null default now(),
    slot bigint,
    xsol double precision not null,
    usd double precision,
    supply double precision
  );
  create index xsol_flow_at on xsol_flow (at);
  create table route_samples (
    id bigserial primary key,
    fork_id bigint references forks(id) on delete cascade,
    at timestamptz not null default now(),
    sol double precision, nav double precision, book_lev double precision,
    buy_open_xsol double precision, buy_open_usd double precision, buy_bps double precision, buy_age_s integer,
    sell_open_xsol double precision, sell_open_usd double precision, sell_bps double precision, sell_age_s integer,
    jup_buy_1k_bps double precision, jup_buy_10k_bps double precision, jup_sell_1k_bps double precision, jup_sell_10k_bps double precision,
    hylo_buy_bps double precision, hylo_sell_bps double precision,
    flow_buy_usd_1h double precision, flow_sell_usd_1h double precision,
    arb_buy_bps double precision, arb_sell_bps double precision, taker_buy_bps double precision, taker_sell_bps double precision,
    eta_buy_min double precision, eta_sell_min double precision,
    who_buy text, who_sell text
  );
  create index route_samples_at on route_samples (at);
  create table filler_events (
    id bigserial primary key,
    fork_id bigint references forks(id) on delete cascade,
    at timestamptz not null default now(),
    route text, action text, mode text,
    xsol double precision, usd double precision, route_bps double precision, edge_bps double precision,
    reason text
  );
  create index filler_events_at on filler_events (at);
  `,
  // 6: natural flow from xSOL's DEX pools too (GeckoTerminal's public trade feed), one row a trade.
  `
  alter table xsol_flow add column source text not null default 'hylo', add column tx text;
  create unique index xsol_flow_tx on xsol_flow (tx) where tx is not null;
  `,
  // 7: rxSOL's price at each pool point, as the page shows it (the book's value over its shares). It had
  //    been rebuilt from the last 50 buys and sales, which read +14,038% once the traders passed 50.
  `alter table pool_points add column rx_price double precision`,
];

// Creates the database the first time (only this one; no other database is touched), then the tables.
export async function connect() {
  if (DB_ADMIN_URL) {
    const admin = new SQL(DB_ADMIN_URL, { max: 1 });
    try {
      const have = await admin`select 1 from pg_database where datname = ${DB_NAME}`;
      if (!have.length) await admin.unsafe(`create database ${DB_NAME}`);
    } finally { await admin.close(); }
  }
  sql = new SQL(DATABASE_URL, { max: 6 });
  await sql`create table if not exists schema_migrations (version integer primary key, applied_at timestamptz not null default now())`;
  const done = new Set((await sql`select version from schema_migrations`).map(r => r.version));
  for (let v = 1; v <= MIGRATIONS.length; v++) {
    if (done.has(v)) continue;
    await sql.begin(async tx => {
      await tx.unsafe(MIGRATIONS[v - 1]);
      await tx`insert into schema_migrations (version) values (${v})`;
    });
  }
}
export async function close() { if (sql) await sql.close(); sql = null; }

const num = v => (v === null || v === undefined ? null : String(v));

// ---------- forks: one row per local fork, so one fork's history never mixes with another's ----------
export async function newFork(rpc, program) {
  await sql`update forks set ended_at = now() where rpc = ${rpc} and ended_at is null`;
  return (await sql`insert into forks (rpc, program) values (${rpc}, ${program}) returning *`)[0];
}
export const openFork = async rpc => (await sql`select * from forks where rpc = ${rpc} and ended_at is null order by id desc limit 1`)[0] ?? null;
export const setForkPool = (id, f) => sql`update forks set pool = ${f.pool}, init_sig = ${f.initSig ?? null}, first_slot = ${num(f.firstSlot)}, first_unix = ${num(f.firstUnix)} where id = ${id}`;
export const endFork = id => sql`update forks set ended_at = now() where id = ${id} and ended_at is null`;

// ---------- settings ----------
export async function loadSettings() {
  return Object.fromEntries((await sql`select key, value from settings`).map(r => [r.key, r.value]));
}
export const saveSetting = (key, value, wallet) => sql`
  insert into settings (key, value, updated_by) values (${key}, ${value}, ${wallet})
  on conflict (key) do update set value = excluded.value, updated_at = now(), updated_by = excluded.updated_by`;

// ---------- prepared transactions ----------
export async function insertTx(t) {
  return (await sql`
    insert into txs (fork_id, action, wallet, params, message, summary, expires_at)
    values (${t.forkId}, ${t.action}, ${t.wallet}, ${t.params}, ${t.message}, ${t.summary ?? null}, now() + ${t.ttlSecs + ' seconds'}::interval)
    returning id, expires_at`)[0];
}
export const getTx = async id => (await sql`select *, expires_at < now() as expired from txs where id = ${id}`)[0] ?? null;
// Only a transaction still waiting for its signature can be claimed, and only once.
export const claimTx = async id => (await sql`update txs set status = 'sending', sent_at = now() where id = ${id} and status = 'prepared' returning id`).length === 1;
export const finishTx = (id, r) => sql`
  update txs set status = ${r.status}, signature = ${r.signature ?? null}, error_code = ${r.errorCode ?? null},
    error_message = ${r.errorMessage ?? null}, units = ${r.units ?? null}, chain_unix = ${num(r.chainUnix)} where id = ${id}`;
export const listTxs = (forkId, limit = 50) => sql`
  select id, action, wallet, status, summary, signature, error_code, error_message, units, chain_unix, created_at
  from txs where fork_id = ${forkId} order by id desc limit ${limit}`;

// ---------- shorts ----------
export async function nextShortId(forkId, owner) {
  return Number((await sql`select coalesce(max(short_id), 0) + 1 as n from shorts where fork_id = ${forkId} and owner = ${owner}`)[0].n);
}
export const recordShortOpen = s => sql`
  insert into shorts (fork_id, address, owner, short_id, deposited, status, opened_unix, deposit_token, deposit_amount, open_tx)
  values (${s.forkId}, ${s.address}, ${s.owner}, ${s.shortId}, ${num(s.deposited)}, 'open', ${num(s.openedUnix)}, ${s.depositToken ?? null}, ${num(s.depositAmount)}, ${s.txId ?? null})
  on conflict (fork_id, address) do nothing`;
export const markShortClosing = (forkId, address, unix) => sql`
  update shorts set status = 'closing', close_requested_unix = ${num(unix)} where fork_id = ${forkId} and address = ${address} and status = 'open'`;
export const markShortClosed = (forkId, address, c) => sql`
  update shorts set status = 'closed', closed_unix = ${num(c.unix)}, payout = ${num(c.payout)}, close_tx = ${c.txId ?? null}
  where fork_id = ${forkId} and address = ${address}`;
export const liveShorts = forkId => sql`select * from shorts where fork_id = ${forkId} and status <> 'closed' order by opened_unix, short_id`;
export const closedShorts = (forkId, owner, limit = 50) => sql`
  select * from shorts where fork_id = ${forkId} and owner = ${owner} and status = 'closed' order by closed_unix desc, short_id desc limit ${limit}`;
export const shortCounts = async forkId => (await sql`
  select count(*) filter (where status <> 'closed')::int as open, count(*) filter (where status = 'closed')::int as closed from shorts where fork_id = ${forkId}`)[0];

// ---------- fills and the activity feed ----------
export const insertFill = f => sql`
  insert into fills (fork_id, tx_id, kind, short, short_other, filler, xasset, stable, price_e9, nav_e9, bps, units, chain_unix, lenders)
  values (${f.forkId}, ${f.txId ?? null}, ${f.kind}, ${f.short ?? null}, ${f.shortOther ?? null}, ${f.filler ?? null}, ${num(f.xasset)}, ${num(f.stable)},
          ${num(f.priceE9)}, ${num(f.navE9)}, ${f.bps}, ${f.units ?? null}, ${num(f.chainUnix)}, ${num(f.lenders ?? 0)})`;
export const listFills = (forkId, limit = 40) => sql`select * from fills where fork_id = ${forkId} order by id desc limit ${limit}`;
export async function fillTotals(forkId) {
  const rows = await sql`select kind, coalesce(sum(stable), 0) as stable, coalesce(sum(xasset), 0) as xasset, count(*)::int as n from fills where fork_id = ${forkId} group by kind`;
  return Object.fromEntries(rows.map(r => [r.kind, { stable: r.stable, xasset: r.xasset, n: r.n }]));
}
// What the shorts needed each hour, and how much of it met inside the pool.
export const hourly = (forkId, limit = 8) => sql`
  select (chain_unix / 3600) * 3600 as hour,
    coalesce(sum(stable) filter (where kind in ('buy_route', 'hylo_sell', 'net')), 0) as selling,
    coalesce(sum(stable) filter (where kind in ('sell_route', 'hylo_buy', 'net')), 0) as buying,
    coalesce(sum(stable) filter (where kind = 'net'), 0) as netted,
    coalesce(sum(stable) filter (where kind in ('buy_route', 'sell_route')), 0) as routes,
    coalesce(sum(stable) filter (where kind in ('hylo_buy', 'hylo_sell')), 0) as hylo
  from fills where fork_id = ${forkId} group by 1 order by 1 desc limit ${limit}`;
export const insertEvent = e => sql`
  insert into events (fork_id, type, wallet, body, data, tx_id, chain_unix)
  values (${e.forkId}, ${e.type}, ${e.wallet ?? null}, ${e.body}, ${e.data ?? null}, ${e.txId ?? null}, ${num(e.chainUnix)})`;
export const listEvents = (forkId, limit = 40) => sql`select id, type, wallet, body, tx_id, chain_unix, created_at from events where fork_id = ${forkId} order by id desc limit ${limit}`;

// ---------- portfolio and analytics ----------
// A wallet's rxSOL buys and sales, oldest first, for its first-in-first-out lots (server.ts `fifo`).
export const walletTrades = (forkId, wallet) => sql`
  select e.id, e.wallet, e.data, e.chain_unix, t.signature from events e left join txs t on t.id = e.tx_id
  where e.fork_id = ${forkId} and e.data->>'cat' in ('open', 'add', 'takeout', 'trade')
    and (e.wallet = ${wallet} or e.data->>'seller' = ${wallet})
  order by e.id asc`;
// The Portfolio page (01 §58): every money event of one wallet, with its transaction's signature,
// and every change to the rxSOL book's supply (all wallets), to price a share at each pool point.
export const walletMoney = (forkId, wallet) => sql`
  select e.id, e.wallet, e.data, e.body, e.chain_unix, t.signature from events e left join txs t on t.id = e.tx_id
  where e.fork_id = ${forkId} and e.data->>'cat' in ('open', 'add', 'takeout', 'trade', 'lend', 'withdraw')
    and (e.wallet = ${wallet} or e.data->>'seller' = ${wallet})
  order by e.id asc`;
export const bookSupply = forkId => sql`
  select data->>'cat' as cat, (data->>'shares')::float8 as shares, chain_unix from events
  where fork_id = ${forkId} and data->>'cat' in ('open', 'add', 'takeout') and data->>'shares' is not null
  order by id asc`;
export const insertPoolPoint = (forkId, p) => sql`
  insert into pool_points (fork_id, chain_unix, nav, idle, debt, lent, cash, earning, claim, shorts, reserve, rx_price)
  values (${forkId}, ${num(p.unix)}, ${p.nav}, ${p.idle}, ${p.debt}, ${p.lent}, ${p.cash}, ${p.earning}, ${p.claim}, ${p.shorts}, ${p.reserve ?? null}, ${p.rxPrice ?? null})
  on conflict (fork_id, chain_unix) do nothing`;
export const lastPoolPoint = async forkId => (await sql`select chain_unix from pool_points where fork_id = ${forkId} order by chain_unix desc limit 1`)[0] ?? null;
export const poolPoints = (forkId, since) => sql`select * from pool_points where fork_id = ${forkId} and chain_unix >= ${num(since)} order by chain_unix`;
export const fillsSince = (forkId, since) => sql`select kind, short, short_other, filler, xasset, stable, bps, lenders, nav_e9, chain_unix from fills where fork_id = ${forkId} and chain_unix >= ${num(since)} order by chain_unix`;
// Money events only (each has a dollar figure). `wallet` keeps the wallet's own and those on its shorts.
export const moneyEvents = ({ forkId, wallet = null, cats = null, since = 0, limit = 10, offset = 0 }) => sql`
  select e.id, e.type, e.wallet, e.body, e.data, e.chain_unix, s.owner, s.short_id
  from events e left join shorts s on s.fork_id = e.fork_id and s.address = e.data->>'short'
  where e.fork_id = ${forkId} and e.data ? 'cat' and e.data->>'usd' is not null and coalesce(e.chain_unix, 0) >= ${num(since)}
    and (${wallet}::text is null or e.wallet = ${wallet} or s.owner = ${wallet})
    and (${cats}::text[] is null or e.data->>'cat' = any(${cats}::text[]))
  order by e.id desc limit ${limit} offset ${offset}`;
export const countMoneyEvents = async ({ forkId, wallet = null, cats = null, since = 0 }) => Number((await sql`
  select count(*)::int as n
  from events e left join shorts s on s.fork_id = e.fork_id and s.address = e.data->>'short'
  where e.fork_id = ${forkId} and e.data ? 'cat' and e.data->>'usd' is not null and coalesce(e.chain_unix, 0) >= ${num(since)}
    and (${wallet}::text is null or e.wallet = ${wallet} or s.owner = ${wallet})
    and (${cats}::text[] is null or e.data->>'cat' = any(${cats}::text[]))`)[0].n);
// Count and dollar total of each money-event category since a chain time (the Short page's 24-hour card).
export const flowTotals = ({ forkId, cats, since }) => sql`
  select e.data->>'cat' as cat, count(*)::int as n, coalesce(sum((e.data->>'usd')::float8), 0)::float8 as usd
  from events e
  where e.fork_id = ${forkId} and e.data->>'usd' is not null and coalesce(e.chain_unix, 0) >= ${num(since)} and e.data->>'cat' = any(${cats}::text[])
  group by 1`;
// Everything behind one position: its open, each fill on it (either side of a net), its close.
export const positionEvents = (forkId, address) => sql`
  select id, type, wallet, body, data, chain_unix from events
  where fork_id = ${forkId} and data ? 'cat' and (data->>'short' = ${address} or data->>'other' = ${address})
  order by id`;
// Per-wallet lending ledger: xSOL in and out, to show what lending has earned.
export const lendLedger = async (forkId, wallet) => (await sql`
  select coalesce(sum((data->>'xsol')::float8) filter (where data->>'cat' = 'lend'), 0) as put,
         coalesce(sum((data->>'xsol')::float8) filter (where data->>'cat' = 'withdraw'), 0) as took,
         min(chain_unix) filter (where data->>'cat' = 'lend') as since
  from events where fork_id = ${forkId} and wallet = ${wallet} and data->>'cat' in ('lend', 'withdraw')`)[0];
export const shortsSince = (forkId, since) => sql`select address, owner, short_id, deposited, status, opened_unix, closed_unix, payout from shorts where fork_id = ${forkId} and (closed_unix is null or closed_unix >= ${num(since)})`;

// ---------- prices ----------
export const insertMarketPoint = (forkId, unix, m) => sql`
  insert into market_points (fork_id, chain_unix, sol, nav, cr, lev) values (${forkId}, ${num(unix)}, ${m.sol}, ${m.nav}, ${m.cr}, ${m.lev})
  on conflict (fork_id, chain_unix) do update set sol = excluded.sol, nav = excluded.nav, cr = excluded.cr, lev = excluded.lev`;
export const marketPoints = forkId => sql`select chain_unix, sol, nav, cr, lev from market_points where fork_id = ${forkId} order by chain_unix`;
export const firstMarketPoint = async forkId => (await sql`select * from market_points where fork_id = ${forkId} order by chain_unix limit 1`)[0] ?? null;
export async function importPriceHistory(asset, points) {
  const have = Number((await sql`select count(*)::int as c from price_history where asset = ${asset}`)[0].c);
  if (have >= points.length) return have;
  for (let i = 0; i < points.length; i += 500) {
    const rows = points.slice(i, i + 500).map(([ms, price]) => ({ asset, ts: new Date(ms), price }));
    await sql`insert into price_history ${sql(rows)} on conflict (asset, ts) do nothing`;
  }
  return points.length;
}
export const priceHistory = (asset, since) => sql`select ts, price from price_history where asset = ${asset} and ts >= ${since} order by ts`;

// ---------- admin ----------
export const insertChallenge = async (wallet, message) => (await sql`
  insert into admin_challenges (wallet, message, expires_at) values (${wallet}, ${message}, now() + interval '5 minutes') returning id`)[0].id;
export const takeChallenge = async id => (await sql`
  update admin_challenges set used = true where id = ${id} and not used and expires_at > now() returning wallet, message`)[0] ?? null;
export const getChallenge = async id => (await sql`select wallet, message from admin_challenges where id = ${id} and not used and expires_at > now()`)[0] ?? null;
export const insertSession = (hash, wallet) => sql`
  insert into admin_sessions (token_hash, wallet, expires_at) values (${hash}, ${wallet}, now() + interval '12 hours')`;
export const getSession = async hash => (await sql`select wallet from admin_sessions where token_hash = ${hash} and expires_at > now()`)[0] ?? null;
export const dropSessions = () => sql`delete from admin_sessions where expires_at < now()`;
export const insertAdminLog = a => sql`
  insert into admin_log (fork_id, wallet, action, detail, tx_id) values (${a.forkId ?? null}, ${a.wallet}, ${a.action}, ${a.detail ?? null}, ${a.txId ?? null})`;
export const listAdminLog = (limit = 30) => sql`select id, wallet, action, detail, tx_id, created_at from admin_log order by id desc limit ${limit}`;

// ---------- route fill odds (research/01 §132), read by Grafana ----------
// The cumulative borrow interest recorded with the last borrow-rate harvest (research/01 §133).
export const lastYieldPaid = async forkId => (await sql`select data->>'paid' as paid from events where fork_id = ${forkId} and data->>'cat' = 'yield' order by id desc limit 1`)[0]?.paid ?? null;
export const insertFlow = f => sql`insert into xsol_flow (slot, xsol, usd, supply, source, tx, at) values (${f.slot ?? null}, ${f.xsol}, ${f.usd ?? null}, ${f.supply ?? null}, ${f.source ?? 'hylo'}, ${f.tx ?? null}, ${f.at ? new Date(f.at) : new Date()}) on conflict do nothing`;
export const priceFlow = nav => sql`update xsol_flow set usd = xsol * ${nav} where usd is null`;
export const recentFlow = since => sql`select extract(epoch from at) * 1000 as at, xsol, usd, source, tx from xsol_flow where at >= to_timestamp(${since / 1000}) order by at`;
export const insertRouteSample = r => sql`insert into route_samples ${sql(r)}`;
export const insertFillerEvent = e => sql`insert into filler_events ${sql(e)}`;
