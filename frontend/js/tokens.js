// Token icons. The rx marks and yxSOL are Riposte's own (rx: the collateral's coin with an x at
// the bottom left and a down arrow at the top right, research/01 §93; yxSOL: the SOL bars and a shield); every other token uses its verified icon from
// Jupiter's token list. Sources and mints: design/app-canvas/project/tokens/README.md.
const FILE = {
  rxSOL: 'rxsol.svg', yxSOL: 'yxsol.svg', xSOL: 'xsol.png', hyUSD: 'hyusd.png', eHYUSD: 'ehyusd.png', sHYUSD: 'ehyusd.png',
  SOL: 'sol.png', WSOL: 'sol.png', USDC: 'usdc.png', USDT: 'usdt.png', JitoSOL: 'jitosol.png', jitoSOL: 'jitosol.png', hyloSOL: 'hylosol.png',
  xBTC: 'xbtc.png', xHYPE: 'xhype.png', xZEC: 'xzec.png', rxBTC: 'rxbtc.svg', rxHYPE: 'rxhype.svg', rxZEC: 'rxzec.svg',
};
export const iconOf = sym => (FILE[sym] ? `/tokens/${FILE[sym]}` : null);
