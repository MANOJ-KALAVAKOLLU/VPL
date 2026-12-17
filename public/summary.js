// Builds the shareable team / auction summary text. Works in the browser (window.VPLSummary) and in Node.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.VPLSummary = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const ROLES = ['BAT', 'WK', 'WK-BAT', 'FAST', 'SPIN', 'AR'];
  const money = n => '₹' + Number(n).toLocaleString('en-IN');
  const roleLabel = r => String(r == null ? '' : r).replace(/-/g, ' · ');
  function teamLines(t) {
    const squad = t.squad || [];
    const spent = squad.reduce((s, p) => s + p.price, 0);
    const foreign = squad.filter(p => p.foreign).length;
    const lines = [`🏏 ${t.name} — VPL auction squad`, `${squad.length} players · Spent ${money(spent)} · Left ${money(10000 - spent)} · Foreign ${foreign}/8`];
    for (const r of ROLES) {
      const a = squad.filter(p => p.role === r);
      if (a.length) lines.push(`${roleLabel(r)}: ` + a.map(p => `${p.name} ${money(p.price)}`).join(', '));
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
  // Draws both squads on a shareable 1080x1350 canvas (image/png export).
  const ROLE_COLORS = { BAT: '#ff9f43', WK: '#2ee08b', 'WK-BAT': '#2ee08b', FAST: '#38bdf8', SPIN: '#c084fc', AR: '#ffc928' };
  function roundRect(g, x, y, w, h, r) {
    g.beginPath();
    g.moveTo(x + r, y); g.arcTo(x + w, y, x + w, y + h, r); g.arcTo(x + w, y + h, x, y + h, r);
    g.arcTo(x, y + h, x, y, r); g.arcTo(x, y, x + w, y, r); g.closePath();
  }
  function fitText(g, text, maxW) {
    text = String(text == null ? '' : text);
    if (g.measureText(text).width <= maxW) return text;
    while (text.length > 1 && g.measureText(text + '…').width > maxW) text = text.slice(0, -1);
    return text + '…';
  }
  function drawPoster(cv, state) {
    const W = 1080, H = 1350, g = cv.getContext('2d');
    cv.width = W; cv.height = H;
    const FONT = 'system-ui, -apple-system, "Segoe UI", Roboto, sans-serif';
    const bg = g.createLinearGradient(0, 0, W, H);
    bg.addColorStop(0, '#0b2a1e'); bg.addColorStop(1, '#04110b');
    g.fillStyle = bg; g.fillRect(0, 0, W, H);
    g.fillStyle = '#ffc928'; g.fillRect(0, 0, W, 12);
    g.textAlign = 'left'; g.textBaseline = 'alphabetic';
    g.fillStyle = '#ffffff'; g.font = '900 66px ' + FONT;
    g.fillText('VPL AUCTION', 52, 110);
    g.fillStyle = '#8fb8a6'; g.font = '700 29px ' + FONT;
    g.fillText('Vellampalli Premier League · Final squads', 54, 154);
    const teams = (state && state.teams) || [];
    const aw = state && state.awards;
    if (aw) {
      const bits = [aw.costliest && ('Costliest ' + aw.costliest.name + ' ' + money(aw.costliest.price)),
        aw.bargain && ('Bargain ' + aw.bargain.name + ' ' + money(aw.bargain.price)),
        aw.war && ('War ' + aw.war.name + ' ' + aw.war.bids + ' bids')];
      g.fillStyle = '#0e3226'; roundRect(g, 52, 178, W - 104, 54, 14); g.fill();
      g.fillStyle = '#ffd75e'; g.font = '700 23px ' + FONT;
      g.fillText(fitText(g, '🏆 ' + bits.join('   ·   '), W - 128), 74, 214);
    }
    const top = 258, bottom = H - 92, gap = 26, pw = (W - 104 - gap) / 2, ph = bottom - top;
    for (let i = 0; i < 2; i++) {
      const t = teams[i] || { name: '—', squad: [], budget: 10000, color: '#2ee08b', emoji: '🏏' };
      const col = /^#[0-9a-f]{6}$/i.test(String(t.color || '')) ? t.color : '#2ee08b';
      const x = 52 + i * (pw + gap);
      g.fillStyle = '#0a2319'; roundRect(g, x, top, pw, ph, 26); g.fill();
      g.strokeStyle = col; g.lineWidth = 3; roundRect(g, x, top, pw, ph, 26); g.stroke();
      g.save(); roundRect(g, x, top, pw, ph, 26); g.clip();
      g.fillStyle = col; g.globalAlpha = 0.2; g.fillRect(x, top, pw, 122); g.globalAlpha = 1;
      g.restore();
      g.fillStyle = col; g.fillRect(x, top, pw, 6);
      g.font = '44px "Segoe UI Emoji","Apple Color Emoji",sans-serif';
      g.fillText(String(t.emoji || '🏏'), x + 22, top + 76);
      g.fillStyle = '#ffffff'; g.font = '900 38px ' + FONT;
      g.fillText(fitText(g, t.name, pw - 136), x + 88, top + 64);
      const squad = t.squad || [];
      const spent = squad.reduce((s, p) => s + (+p.price || 0), 0);
      const left = t.budget == null ? 10000 - spent : t.budget;
      g.fillStyle = '#a9cdbd'; g.font = '600 23px ' + FONT;
      g.fillText(fitText(g, 'Spent ' + money(spent) + ' · Left ' + money(left) + ' · ' + squad.length + ' players', pw - 40), x + 24, top + 102);
      g.strokeStyle = 'rgba(255,255,255,.09)'; g.lineWidth = 1; g.beginPath(); g.moveTo(x + 20, top + 126); g.lineTo(x + pw - 20, top + 126); g.stroke();
      const listTop = top + 136, listH = ph - 148;
      if (!squad.length) {
        g.fillStyle = '#7fae99'; g.font = '600 26px ' + FONT; g.fillText('No players bought.', x + 24, listTop + 44);
      } else {
        const rowH = Math.min(50, listH / squad.length);
        squad.forEach((p, k) => {
          const y = listTop + k * rowH;
          if (k % 2 === 1) { g.fillStyle = 'rgba(255,255,255,.035)'; g.fillRect(x + 14, y, pw - 28, rowH); }
          const cy = y + rowH * 0.68;
          g.fillStyle = ROLE_COLORS[p.role] || '#9fb8ad';
          g.font = '800 18px ' + FONT;
          g.fillText(roleLabel(p.role).replace(/\s/g, '').slice(0, 7), x + 24, cy);
          g.fillStyle = '#ffffff'; g.font = '700 26px ' + FONT;
          const nm = fitText(g, p.name, pw - 24 - 78 - 130);
          g.fillText(nm, x + 24 + 74, cy);
          g.fillStyle = '#ffd75e'; g.font = '800 26px ' + FONT; g.textAlign = 'right';
          g.fillText(money(p.price), x + pw - 22, cy);
          g.textAlign = 'left';
        });
      }
    }
    g.fillStyle = '#8fb8a6'; g.font = '600 23px ' + FONT;
    g.fillText('Unsold: ' + ((state && state.unsold) || []).length + ' players', 54, H - 36);
    g.textAlign = 'right'; g.fillStyle = '#ffc928'; g.font = '800 23px ' + FONT;
    g.fillText('VPL live auction', W - 54, H - 36); g.textAlign = 'left';
    return cv;
  }
  return { teamText, fullText, drawPoster, roleLabel };
});
