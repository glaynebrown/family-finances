/* Weekly import of a Navy Federal transactions CSV.

   Reads the file in the browser (nothing is uploaded), works out which rows
   are spending, and suggests a category for each:
     merchant rule (learned from past imports)  >  the bank's own category
   Bills, transfers and anything already imported are skipped. Venmo and
   anything without a guess is left for review.

   Row: { i, key, ruleKey, name, date, post, amount (+ spent, − refund),
          bankCat, kind: 'buy'|'refund'|'transfer', status: 'dup'|'skip'|'review',
          cat ('' = not picked, 'skip', 'uncat' or a category id), tags, ask,
          reason, splits: null | [{ amount, cat }], remember } */

const Imp = (() => {
  // Split CSV text into rows of cells (handles quotes and commas in quotes).
  function parseCSV(text) {
    const rows = [];
    let row = [];
    let cell = '';
    let q = false;
    text = text.replace(/^﻿/, '');
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (q) {
        if (ch === '"' && text[i + 1] === '"') { cell += '"'; i++; }
        else if (ch === '"') q = false;
        else cell += ch;
      } else if (ch === '"') q = true;
      else if (ch === ',') { row.push(cell); cell = ''; }
      else if (ch === '\n' || ch === '\r') {
        if (ch === '\r' && text[i + 1] === '\n') i++;
        row.push(cell); cell = '';
        if (row.some(c => c !== '')) rows.push(row);
        row = [];
      } else cell += ch;
    }
    row.push(cell);
    if (row.some(c => c !== '')) rows.push(row);
    return rows;
  }

  const isoDate = s => {
    const m = String(s || '').trim().match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
    return m ? `${m[3]}-${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')}` : null;
  };

  // Navy Federal's export columns, by header name.
  function records(text) {
    const rows = parseCSV(text);
    if (!rows.length) throw new Error('That file is empty.');
    const head = rows[0].map(h => h.trim().toLowerCase());
    const col = name => head.indexOf(name);
    const need = ['posting date', 'transaction date', 'amount', 'credit debit indicator', 'description'];
    if (need.some(n => col(n) < 0)) throw new Error('That doesn’t look like a Navy Federal transactions file (CSV).');
    const g = (r, n) => (col(n) >= 0 ? (r[col(n)] || '').trim() : '');
    return rows.slice(1).map(r => ({
      post: isoDate(g(r, 'posting date')) || isoDate(g(r, 'transaction date')),
      date: isoDate(g(r, 'transaction date')) || isoDate(g(r, 'posting date')),
      amount: Math.abs(parseFloat(g(r, 'amount').replace(/[^0-9.\-]/g, '')) || 0),
      credit: /credit/i.test(g(r, 'credit debit indicator')),
      group: g(r, 'type group') || g(r, 'type'),
      desc: g(r, 'description'),
      bankCat: g(r, 'category'),
    })).filter(x => x.date && x.amount);
  }

  // "Debit-Dc 0416 Healthy Minds Ther XX-6940" -> "Healthy Minds Ther"
  const prettyName = d => d.replace(/^debit-dc \d+\s*/i, '').replace(/\s*xx-\d+\s*$/i, '').trim();
  // A stable merchant key for rules: lowercase, no numbers/punctuation, first 3 words.
  const keyOf = d => prettyName(d).toLowerCase()
    .replace(/^adjustment - cr\s*/, '').replace(/^payment to\s*/, '').replace(/['’]/g, '')
    .replace(/[#*]\S*/g, ' ').replace(/\b\d+\b/g, ' ').replace(/[^a-z& ]/g, ' ')
    .replace(/\s+/g, ' ').trim().split(' ').slice(0, 3).join(' ');
  const words = s => s.toLowerCase().replace(/['’]/g, '').replace(/[^a-z0-9& ]/g, ' ').split(/\s+/).filter(Boolean);

  // First guesses from the bank's own category.
  const BANK = {
    groceries: { cat: 'food' },
    'restaurants/dining': { cat: 'food', tags: ['Eating out'] },
    'home improvement': { cat: 'home' },
    'healthcare/medical': { ask: true, tags: ['Medical'] },
  };

  // A store's brand, without the store number or town: "Wal-Mart #1828 Glen Allen VA"
  // -> "walmart", "Food Lion 1234 Richmond" -> "foodlion". Letters only, no spaces.
  const squash = s => String(s || '').toLowerCase().replace(/['’]/g, '').replace(/[^a-z&]/g, '');
  const ALIASES = [[/^wm\s*supercenter\b/i, 'Walmart'], [/^wal[\s-]*mart\b/i, 'Walmart']];
  function brandOf(name) {
    let n = prettyName(String(name || '')).replace(/^adjustment - cr\s*/i, '').replace(/^payment to\s*/i, '');
    for (const [re, to] of ALIASES) n = n.replace(re, to);
    // Everything before the first store number ("#1828", "00012345", "800-925-6278").
    const cut = n.split(/\s+/).findIndex((w, i) => i > 0 && /\d|^#/.test(w));
    const words = (cut > 0 ? n.split(/\s+/).slice(0, cut) : n.split(/\s+/)).map(w => w.replace(/#.*$/, '').replace(/\.com$/i, '')).filter(Boolean);
    // No number to cut at: drop a trailing state ("Stafford VA") and the town before it.
    if (cut <= 0 && words.length > 2 && /^[A-Z]{2}$/.test(words[words.length - 1])) words.splice(-2);
    return squash(words.slice(0, 3).join(' '));
  }
  // Store rules (a category, or ask each time) match by brand, so one Walmart rule
  // covers every Walmart. rule.match = the brand (editable in Settings); older rules
  // use the brand of the name they were saved with. Bills, shares, transfers and
  // skips still need the exact store key (a transfer's account digits matter).
  const brandRule = r => r && (r.action === 'cat' || r.action === 'ask');
  const brandKeyOf = (rules, desc) => {
    const b = squash(ALIASES.reduce((n, [re, to]) => n.replace(re, to), prettyName(desc).replace(/^payment to\s*/i, '')));
    let best = null, len = 0;
    for (const [k, r] of Object.entries(rules)) {
      if (!brandRule(r)) continue;
      const m = squash(r.match) || brandOf(r.name || k);
      if (m.length >= 3 && b.startsWith(m) && m.length > len) { best = k; len = m.length; }
    }
    return best;
  };
  const exactKey = (rules, key) => (rules[key] ? key : Object.keys(rules).find(r => key.startsWith(r + ' ')) || null);
  const ruleKeyFor = (rules, key, desc) => exactKey(rules, key) || (desc && !/^transfer (to|from)/i.test(desc) ? brandKeyOf(rules, desc) : null) || key;
  const findRule = (rules, key, desc) => { const k = ruleKeyFor(rules, key, desc); return rules[k] || null; };

  // Matches one of the automatic bills? "Payment to State Farm" matches the
  // State Farm bill by name alone; a plain store name ("Amazon") also has to be
  // within a couple percent of the bill amount, so everyday Amazon orders don't
  // get mistaken for the Amazon bill.
  function billFor(H, rec) {
    const pretty = prettyName(rec.desc);
    const dw = new Set(words(pretty));
    const paymentTo = /^payment to /i.test(pretty);
    for (const b of H.bills || []) {
      const bw = words(b.name).filter(w => !['payment', 'family', '-'].includes(w));
      if (!bw.length || !bw.every(w => dw.has(w))) continue;
      if (paymentTo) return b;
      // Shared bills (AT&T) charge our part plus everyone else's.
      const shares = (H.helpers || []).filter(h => h.bill === b.id).reduce((t, h) => t + (Number(h.amount) || 0), 0);
      const amts = [Number(b.amount) || 0, ...(b.changes || []).map(c => Number(c.amount) || 0)].flatMap(a => [a, a + shares]);
      if (amts.some(a => Math.abs(a - rec.amount) <= Math.max(0.5, a * 0.02))) return b;
    }
    return null;
  }
  // Name matches a bill but the amount doesn't (a price went up): asked, not guessed.
  function billByName(H, rec) {
    const dw = new Set(words(prettyName(rec.desc)));
    return (H.bills || []).find(b => {
      const bw = words(b.name).filter(w => !['payment', 'family', '-'].includes(w));
      return bw.length && bw.every(w => dw.has(w));
    }) || null;
  }

  // An unpaid "other expense" that month, closest within 10%.
  function otherGuess(months, rec) {
    let best = null;
    for (const o of (months[D.ymOf(rec.date)] || {}).other || []) {
      const a = Number(o.amount) || 0;
      const gap = Math.abs(a - rec.amount);
      if (!o.paid && a > 0 && gap <= a * 0.1 && (!best || gap < best.gap)) best = { o, gap };
    }
    return best;
  }

  // A shared-bill share still owed that month, closest within 10%.
  function heldGuess(months, rec) {
    let best = null;
    for (const h of (months[D.ymOf(rec.date)] || {}).held || []) {
      const a = Number(h.amount) || 0;
      const gap = Math.abs(a - rec.amount);
      if (!h.received && a > 0 && gap <= a * 0.1 && (!best || gap < best.gap)) best = { h, gap };
    }
    return best && best.h;
  }

  // This month's Additional income not checked off yet, closest within 10%.
  function backGuess(months, rec) {
    let best = null;
    for (const b of (months[D.ymOf(rec.date)] || {}).back || []) {
      const a = Number(b.amount) || 0;
      const gap = Math.abs(a - rec.amount);
      if (!b.received && a > 0 && gap <= a * 0.1 && (!best || gap < best.gap)) best = { b, gap };
    }
    return best && best.b;
  }

  // No name match: a bill within a dollar (or 2%) of the payment that the bank
  // hasn't shown as paid yet that month. Closest amount wins.
  function billByAmount(H, rec, months) {
    const ym = D.ymOf(rec.date);
    const M = months[ym] || {};
    let best = null;
    for (const b of H.bills || []) {
      if ((M.bills || {})[b.id] && M.bills[b.id].posted) continue;
      const a = Calc.billCharge(M, b, ym);
      const gap = Math.abs(a - rec.amount);
      if (a > 0 && gap <= Math.max(1, a * 0.02) && (!best || gap < best.gap)) best = { b, gap };
    }
    return best && best.b;
  }

  function classify(text, H, months) {
    const rules = H.rules || {};
    const recs = records(text);
    const seen = {};
    const xferUsed = new Set();
    const rows = recs.map((rec, i) => {
      const mkey = keyOf(rec.desc);
      // Rules for transfers keep the account's last digits ("Transfer From Checking -1526"
      // is one person, -7087 another). Import keys don't, so old imports still match.
      const acct = /^transfer (to|from)/i.test(rec.desc) && (rec.desc.match(/-\s*(\d{3,})\s*$/) || [])[1];
      const rkey = acct ? `${mkey} ${acct}` : mkey;
      const base = `${rec.date}|${rec.amount.toFixed(2)}|${rec.credit ? 'c' : 'd'}|${mkey}`;
      seen[base] = (seen[base] || 0) + 1;
      const key = `${base}#${seen[base]}`;
      const isBuy = /^pos$/i.test(rec.group) && !rec.credit;
      const isRefund = rec.credit && (/^credit$/i.test(rec.group) || /refund|adjust/i.test(rec.bankCat));
      const venmo = /venmo/i.test(rec.desc);
      // Cash pulled from checking: it's spending, but only you know what it was for.
      const atm = !rec.credit && (/atm/i.test(rec.group) || /\batm\b|withdrawal/i.test(rec.desc));
      const row = {
        i, key, ruleKey: ruleKeyFor(rules, rkey, rec.desc), name: prettyName(rec.desc) || rec.desc, date: rec.date, post: rec.post,
        amount: isRefund ? -rec.amount : rec.amount, bankCat: rec.bankCat,
        kind: isBuy ? 'buy' : isRefund ? 'refund' : 'transfer', status: 'review', cat: '', tags: [], ask: false,
        reason: '', splits: null, remember: false, venmo,
      };
      const done = ((months[D.ymOf(rec.date)] || {}).importedKeys || []).includes(key);
      if (done) { row.status = 'dup'; return row; }
      // Paychecks that land in checking (Settings → Features): a deposit that
      // isn't a transfer, refund or Venmo. Asked once, then remembered.
      const deposit = rec.credit && !isRefund && !/transfer (from|to)/i.test(rec.desc) && (/deposit|ach credit|direct dep/i.test(rec.group) || /^deposit\b/i.test(rec.desc));
      if (deposit && (H.features || {}).payInChecking) {
        const pr = findRule(rules, rkey, rec.desc);
        row.payCandidate = true;
        row.amount = rec.amount;
        row.backGuess = (backGuess(months, rec) || {}).id || '';
        if (pr && pr.action === 'pay') { row.cat = 'pay'; row.reason = 'Paycheck (from your rule)'; return row; }
        if (pr && pr.action === 'skip') { row.status = 'skip'; row.cat = 'skip'; row.reason = 'Skipped by your rule'; return row; }
        row.reason = 'Money in — is this a paycheck?';
        row.remember = true;
        return row;
      }
      // Other money in (mobile deposit, a check, ACH): one of this month's Additional
      // income items within 10%? Otherwise it's offered as new Additional income.
      const moneyIn = rec.credit && !isRefund && !venmo && !/^transfer$/i.test(rec.group) && !/transfer (from|to)/i.test(rec.desc);
      if (moneyIn) {
        const pr = findRule(rules, rkey, rec.desc);
        if (pr && pr.action === 'skip') { row.status = 'skip'; row.cat = 'skip'; row.reason = 'Skipped by your rule'; return row; }
        row.incomeAsk = true;
        row.amount = rec.amount;
        // A shared-bill share sent by Zelle or deposit: same as a transfer in.
        const owed = ((months[D.ymOf(rec.date)] || {}).held || []).filter(h => !h.received);
        const ruled = pr && pr.action === 'held' && owed.find(h => h.id === pr.helperId);
        if (ruled) { row.cat = `held:${ruled.id}`; row.reason = `${ruled.name}’s share (your rule)`; return row; }
        const share = heldGuess(months, rec);
        const guess = !share && backGuess(months, rec);
        row.heldGuess = share ? share.id : '';
        row.backGuess = guess ? guess.id : '';
        row.cat = share || guess ? '' : 'income';
        row.reason = share ? `Is this ${share.name}’s share (${money(share.amount)})?` : guess ? `Is this your ${guess.name} (${money(guess.amount)})?` : 'Money in — added to Additional income';
        return row;
      }
      if (atm) { row.venmo = true; row.reason = 'Cash withdrawal — pick a category or skip'; return row; }
      if (venmo) { row.reason = rec.credit ? 'Venmo in — your call' : 'Venmo — your call'; row.amount = rec.credit ? -rec.amount : rec.amount; return row; }
      // A savings ↔ checking transfer already entered on Overview (tap Savings/Excess): skip it.
      if (/transfer/i.test(rec.desc) || /^transfer$/i.test(rec.group)) {
        const M0 = months[D.ymOf(rec.date)] || {};
        const list = rec.credit ? M0.back || [] : M0.other || [];
        const xf = list.find(x => x.xfer && !(M0.xferSeen || []).includes(x.id) && !xferUsed.has(x.id) && Math.abs((Number(x.amount) || 0) - rec.amount) < 0.01);
        if (xf) {
          xferUsed.add(xf.id);
          Object.assign(row, { status: 'skip', cat: 'skip', xferId: xf.id, xferKind: rec.credit ? 'back' : 'other', reason: `Your transfer ${rec.credit ? 'from' : 'to'} savings — already counted` });
          return row;
        }
      }
      // Bill payments (card or ACH) are skipped but remembered, so the bill shows as paid.
      const rule0 = findRule(rules, rkey, rec.desc);
      // A bill rule only counts when the amount matches that bill (rent is $1,700 to
      // Demaris; other amounts to her still ask). The amount comes from Settings → Bills.
      const ruleBill0 = rule0 && rule0.action === 'bill' && (H.bills || []).find(b => b.id === rule0.billId);
      const ruleAmt = ruleBill0 && Calc.billCharge(months[D.ymOf(rec.date)], ruleBill0, D.ymOf(rec.date));
      const ruleBill = ruleBill0 && Math.abs(ruleAmt - rec.amount) <= Math.max(0.5, ruleAmt * 0.02) ? ruleBill0 : null;
      const bill0 = !rec.credit && (ruleBill || (!(rule0 && rule0.action === 'cat') && billFor(H, rec)));
      const ym = D.ymOf(rec.date);
      const askBill = (guess, reason) => {
        row.billAsk = true;
        row.billGuess = guess ? guess.id : '';
        row.reason = reason || (guess ? `Is this your ${guess.name} bill (${money(Calc.billCharge(months[ym], guess, ym))})?` : 'Money out — a bill, spending, or skip?');
        return row;
      };
      if (bill0) {
        const amt = Calc.billCharge(months[ym], bill0, ym);
        // Way off the usual amount: make sure it really is that bill.
        if (Math.abs(amt - rec.amount) > amt * 0.1) return askBill(bill0, `Looks like your ${bill0.name} bill, but it’s ${money(rec.amount)} (usually ${money(amt)}) — is it?`);
        row.status = 'skip'; row.cat = 'skip'; row.billId = bill0.id; row.charged = rec.amount;
        row.reason = `Matches your ${bill0.name} bill${Math.abs(amt - rec.amount) > 1 ? ` — charged ${money(rec.amount)} (expected ${money(amt)}); this month’s amount will be updated` : ''}`;
        return row;
      }
      // A card charge with a bill's name at a different amount (Spotify went up): ask.
      const named = !rec.credit && !(rule0 && (rule0.action === 'cat' || rule0.action === 'ask')) && billByName(H, rec);
      if (named) {
        const amt = Calc.billCharge(months[ym], named, ym);
        return askBill(named, `Looks like your ${named.name} bill, but it’s ${money(rec.amount)} (usually ${money(amt)}) — is it?`);
      }
      // Any other money out (ACH, "Payment to…", a transfer, a check, a fee): a bill
      // (one suggested by amount), spending in a category, or skip. Asked until remembered.
      if (!rec.credit && !isBuy && !(rule0 && (rule0.action === 'cat' || rule0.action === 'ask'))) {
        if (rule0 && rule0.action === 'skip') { row.status = 'skip'; row.cat = 'skip'; row.reason = rule0.note ? `Skipped — ${rule0.note}` : 'Skipped by your rule'; return row; }
        // An "other expense" this month within 10% (a card payment, say) beats a bill further off.
        const bill = billByAmount(H, rec, months);
        const other = otherGuess(months, rec);
        if (other && (!bill || other.gap < Math.abs(Calc.billCharge(months[ym], bill, ym) - rec.amount))) {
          row.otherGuess = other.o.id;
          return askBill(null, `Is this your ${other.o.name} (${money(other.o.amount)})?`);
        }
        return askBill(bill);
      }
      // Transfers in (someone sending a shared-bill share, or your own money moving):
      // a share still owed that month within 10%, Additional income, or skip.
      if (rec.credit && !isRefund) {
        row.incomeAsk = true;
        row.transferIn = true;
        row.amount = rec.amount;
        if (rule0 && rule0.action === 'skip') { row.status = 'skip'; row.cat = 'skip'; row.reason = 'Skipped by your rule'; return row; }
        const held = ((months[ym] || {}).held || []).filter(h => !h.received);
        const ruled = rule0 && rule0.action === 'held' && held.find(h => h.id === rule0.helperId);
        if (ruled) { row.cat = `held:${ruled.id}`; row.reason = `${ruled.name}’s share (your rule)`; return row; }
        const share = heldGuess(months, rec);
        const back = !share && backGuess(months, rec);
        row.heldGuess = share ? share.id : '';
        row.backGuess = back ? back.id : '';
        row.reason = share ? `Is this ${share.name}’s share (${money(share.amount)})?` : back ? `Is this your ${back.name} (${money(back.amount)})?` : 'Transfer in — a share, Additional income, or your own money moving?';
        return row;
      }
      const rule = rule0;
      if (rule && rule.action === 'skip') { row.status = 'skip'; row.cat = 'skip'; row.reason = rule.note ? `Skipped — ${rule.note}` : 'Skipped by your rule'; return row; }
      if (rule && rule.action === 'ask') { row.ask = true; row.tags = [...(rule.tags || [])]; row.reason = 'You pick the category each time'; return row; }
      if (rule && rule.action === 'cat') { row.cat = rule.cat; row.tags = [...(rule.tags || [])]; row.reason = 'From your rule'; return row; }
      const guess = BANK[(rec.bankCat || '').toLowerCase()];
      if (guess && guess.ask) { row.ask = true; row.tags = [...(guess.tags || [])]; row.reason = `${rec.bankCat} — pick a category`; return row; }
      if (guess) { row.cat = guess.cat; row.tags = [...(guess.tags || [])]; row.guessed = true; row.reason = `Bank says ${rec.bankCat} — check it`; return row; }
      row.reason = rec.bankCat ? `Bank says ${rec.bankCat}` : 'New store';
      return row;
    });
    // Rows the categories list doesn't know (e.g. a deleted category) need a pick.
    const ids = new Set((H.categories || []).map(c => c.id));
    for (const r of rows) if (r.cat && !['skip', 'uncat', 'unexp', 'pay', 'income'].includes(r.cat) && !r.cat.includes(':') && !ids.has(r.cat)) { r.cat = ''; }
    const dates = recs.map(r => r.post || r.date).sort();
    return { rows, from: dates[0], through: dates[dates.length - 1] };
  }

  return { classify, keyOf, brandOf, squash };
})();
