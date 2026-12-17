// Builds the shareable team / auction summary text. Works in the browser (window.VPLSummary) and in Node.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.VPLSummary = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const ROLES = ['BAT', 'WK', 'FAST', 'SPIN', 'AR'];
  const money = n => '₹' + Number(n).toLocaleString('en-IN');
  function teamLines(t) {
    const squad = t.squad || [];
    const spent = squad.reduce((s, p) => s + p.price, 0);
    const foreign = squad.filter(p => p.foreign).length;
    const lines = [`🏏 ${t.name} — VPL auction squad`, `${squad.length} players · Spent ${money(spent)} · Left ${money(10000 - spent)} · Foreign ${foreign}/8`];
    for (const r of ROLES) {
      const a = squad.filter(p => p.role === r);
      if (a.length) lines.push(`${r}: ` + a.map(p => `${p.name} ${money(p.price)}`).join(', '));
    }
    return lines;
  }
  function teamText(t) { return teamLines(t).join('\n'); }
  function fullText(state) {
    const lines = ['🏆 Vellampalli Premier League — Auction summary'];
    for (const t of state.teams || []) lines.push('', ...teamLines(t));
    lines.push('', `Unsold: ${(state.unsold || []).length} players`);
    return lines.join('\n');
  }
  return { teamText, fullText };
});
