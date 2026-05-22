/* ============================================================
   Status Panel — LitRPG Character Manager
   Vanilla JS, single-file logic. Persists to localStorage.
   ============================================================ */
(() => {
  'use strict';

  // ---------- Constants ----------
  const STORAGE_KEY = 'statuspanel:state:v1';
  const SCHEMA_VERSION = 1;
  // EXP awarded for defeating an enemy of level L: EXP = 10 × L²
  const DEFAULT_ENEMY_FORMULA = '10 * L^2';
  const DEFAULT_ENEMY_TABLE = { 1: 10, 5: 250, 10: 1000, 25: 6250, 50: 25000, 100: 100000 };
  const DEFAULT_STATS = [
    { name: 'STR', value: 10, growth: 1 },
    { name: 'DEX', value: 10, growth: 1 },
    { name: 'INT', value: 10, growth: 1 },
    { name: 'VIT', value: 10, growth: 1 },
    { name: 'AGI', value: 10, growth: 1 },
    { name: 'LUK', value: 5, growth: 0.5 },
  ];
  const EQUIP_SLOTS = ['weapon', 'armor', 'accessory1', 'accessory2'];
  const SLOT_LABELS = { weapon: 'Weapon', armor: 'Armor', accessory1: 'Accessory I', accessory2: 'Accessory II' };

  // ---------- Helpers ----------
  const $  = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
  const uid = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
  const now = () => new Date().toISOString();
  const escapeHtml = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));

  // ---------- State ----------
  let state = loadState();

  function loadState() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && parsed.schemaVersion === SCHEMA_VERSION) return parsed;
      }
    } catch (e) { console.warn('Failed to load state:', e); }
    return {
      schemaVersion: SCHEMA_VERSION,
      activeCharacterId: null,
      characters: {},
      settings: { sound: true, haptic: true, autoHeal: true },
    };
  }

  function saveState() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
    } catch (e) {
      console.warn('Save failed:', e);
      toast('Save failed — storage may be full.', 'error');
    }
  }

  function getActive() {
    return state.characters[state.activeCharacterId] || null;
  }

  // ---------- Default character ----------
  function makeCharacter(name = 'New Hero') {
    const stats = DEFAULT_STATS.map(s => ({ id: uid(), ...s }));
    return {
      id: uid(),
      name,
      avatar: null,
      job: '',
      jobLevel: 1,
      level: 1,
      currentExp: 0,
      // EXP curve: 100 + 10n² where n = current level (implemented as mode:'fixed')
      expCurve: { mode: 'fixed', base: 100, exponent: 2, flat: 10, table: {} },
      stats,
      hp: { current: 100, max: 100, growth: 10 },
      mp: { current: 50, max: 50, growth: 5 },
      cpFormula: 'LEVEL*10 + STR + DEX + INT + HP/10 + MP/10',
      skills: [],
      inventory: { equipped: { weapon: null, armor: null, accessory1: null, accessory2: null }, items: [] },
      titles: [],
      quests: [],
      journal: [{ timestamp: now(), type: 'manual', message: `Character ${name} created.` }],
      enemyExp: { mode: 'formula', formula: DEFAULT_ENEMY_FORMULA, table: { ...DEFAULT_ENEMY_TABLE } },
      createdAt: now(),
      updatedAt: now(),
    };
  }

  // Migrate legacy character.enemyTable → character.enemyExp
  function migrateCharacter(c) {
    if (!c) return c;
    if (!c.enemyExp) {
      c.enemyExp = {
        mode: c.enemyTable ? 'table' : 'formula',
        formula: DEFAULT_ENEMY_FORMULA,
        table: c.enemyTable && Object.keys(c.enemyTable).length ? c.enemyTable : { ...DEFAULT_ENEMY_TABLE },
      };
      delete c.enemyTable;
    }
    return c;
  }

  // ---------- EXP curves ----------
  // Default: EXP(n->n+1) = 100 + 10*n^2  where n = current level
  function expRequiredForLevel(char, level) {
    if (level <= 1) return 0;
    const n = level - 1; // n = current level (0-indexed from perspective of the level-up cost)
    const c = char.expCurve || { mode: 'fixed' };
    if (c.mode === 'table') {
      const entries = Object.entries(c.table || {})
        .map(([k, v]) => [parseInt(k, 10), parseFloat(v) || 0])
        .filter(([k]) => Number.isFinite(k))
        .sort((a, b) => a[0] - b[0]);
      if (!entries.length) return Math.max(1, Math.round(100 + 10 * n * n));
      let best = entries[0][1];
      for (const [lv, cost] of entries) {
        if (lv <= level) best = cost;
        else break;
      }
      return Math.max(1, Math.round(best));
    }
    if (c.mode === 'formula') {
      // Custom formula mode: base * n^exponent + flat * n
      const base = Number(c.base) || 100;
      const exp  = Number(c.exponent) || 2;
      const flat = Number(c.flat) || 10;
      return Math.max(1, Math.round(base * Math.pow(n, exp) + flat * n));
    }
    // Default fixed mode: 100 + 10*n^2
    return Math.max(1, Math.round(100 + 10 * n * n));
  }

  function expToNext(char) {
    return expRequiredForLevel(char, char.level + 1);
  }

  function expFromEnemyLevel(char, enemyLevel) {
    const L = Math.max(1, enemyLevel);
    const ee = char.enemyExp || { mode: 'formula', formula: DEFAULT_ENEMY_FORMULA };
    // Formula mode: evaluate the formula string (default: 10 * L^2)
    if (ee.mode !== 'table') {
      const formulaStr = (ee.formula || DEFAULT_ENEMY_FORMULA)
        .replace(/\^/g, '**')           // handle ^ as power
        .replace(/\bL\b/gi, String(L)); // substitute L
      try {
        if (!/^[\d+\-*/().\s*]*$/.test(formulaStr)) throw new Error('unsafe');
        // eslint-disable-next-line no-new-func
        const result = Function('"use strict";return (' + formulaStr + ');')();
        return Math.max(0, Math.round(Number.isFinite(result) ? result : 0));
      } catch {
        return Math.round(10 * L * L); // fallback to 10*L^2
      }
    }
    // Table mode: interpolate
    const table = ee.table || DEFAULT_ENEMY_TABLE;
    const entries = Object.entries(table)
      .map(([k, v]) => [parseInt(k, 10), parseFloat(v) || 0])
      .filter(([k]) => Number.isFinite(k))
      .sort((a, b) => a[0] - b[0]);
    if (!entries.length) return Math.round(10 * L * L);
    if (L <= entries[0][0]) return Math.round(entries[0][1]);
    if (L >= entries[entries.length - 1][0]) return Math.round(entries[entries.length - 1][1]);
    for (let i = 0; i < entries.length - 1; i++) {
      const [l0, e0] = entries[i];
      const [l1, e1] = entries[i + 1];
      if (L >= l0 && L <= l1) {
        const t = (L - l0) / (l1 - l0);
        return Math.round(e0 + (e1 - e0) * t);
      }
    }
    return 0;
  }

  // ---------- Combat power ----------
  function computeCombatPower(char) {
    if (!char) return 0;
    const formula = (char.cpFormula || '').trim() || 'LEVEL*10';
    const vars = { LEVEL: char.level, JOB_LEVEL: char.jobLevel || 0, HP: char.hp.max, MP: char.mp.max };
    for (const s of char.stats) {
      const key = (s.name || '').toUpperCase().replace(/[^A-Z0-9_]/g, '');
      if (key) vars[key] = Number(s.value) || 0;
    }
    // Add bonuses from equipped items and titles
    const bonuses = computeEquipBonuses(char);
    for (const [k, v] of Object.entries(bonuses.stats)) {
      vars[k] = (vars[k] || 0) + v;
    }
    vars.HP += bonuses.hp;
    vars.MP += bonuses.mp;
    try {
      return Math.round(evalFormula(formula, vars));
    } catch (e) {
      return 0;
    }
  }

  // Safe arithmetic evaluator: numbers, identifiers, + - * / ( ) % only.
  function evalFormula(expr, vars) {
    // Replace identifiers with values (longest-match first so STR_PLUS doesn't match STR)
    const tokens = Array.from(expr.matchAll(/([A-Z_][A-Z0-9_]*)|([0-9]*\.?[0-9]+)|([+\-*/()%\s])/gi));
    let out = '';
    for (const m of tokens) {
      if (m[1]) {
        const v = vars[m[1].toUpperCase()];
        out += (Number.isFinite(v) ? v : 0);
      } else if (m[2]) {
        out += m[2];
      } else if (m[3]) {
        out += m[3];
      }
    }
    if (!/^[\d+\-*/()%.\s]*$/.test(out)) throw new Error('Unsafe formula');
    // eslint-disable-next-line no-new-func
    const result = Function('"use strict";return (' + (out || '0') + ');')();
    return Number.isFinite(result) ? result : 0;
  }

  // ---------- Equip bonuses ----------
  function computeEquipBonuses(char) {
    const result = { stats: {}, hp: 0, mp: 0 };
    if (!char) return result;
    // From equipped items
    for (const slot of EQUIP_SLOTS) {
      const itemId = char.inventory.equipped[slot];
      if (!itemId) continue;
      const item = char.inventory.items.find(it => it.id === itemId);
      if (!item) continue;
      for (const b of (item.statBonuses || [])) {
        const k = (b.statName || '').toUpperCase();
        if (k) result.stats[k] = (result.stats[k] || 0) + (Number(b.value) || 0);
      }
      result.hp += Number(item.hpBonus) || 0;
      result.mp += Number(item.mpBonus) || 0;
    }
    // From equipped titles
    for (const t of (char.titles || [])) {
      if (!t.equipped) continue;
      for (const b of (t.statBonuses || [])) {
        const k = (b.statName || '').toUpperCase();
        if (k) result.stats[k] = (result.stats[k] || 0) + (Number(b.value) || 0);
      }
      result.hp += Number(t.hpBonus) || 0;
      result.mp += Number(t.mpBonus) || 0;
    }
    return result;
  }

  function getStatBonus(char, statName) {
    const k = (statName || '').toUpperCase();
    return computeEquipBonuses(char).stats[k] || 0;
  }

  // ---------- Level up ----------
  function awardExp(char, amount) {
    let gained = Math.max(0, Math.round(amount));
    if (!gained) return { levels: 0, totalGained: 0, details: [] };
    let levels = 0;
    const details = [];
    const startLevel = char.level;
    let needed = expToNext(char);
    while (gained > 0) {
      if (char.currentExp + gained < needed) {
        char.currentExp += gained;
        gained = 0;
      } else {
        const used = needed - char.currentExp;
        gained -= used;
        char.currentExp = 0;
        const oldLevel = char.level;
        char.level += 1;
        levels += 1;

        // Apply stat growth
        const statChanges = [];
        for (const s of char.stats) {
          const inc = Number(s.growth) || 0;
          if (inc) {
            s.value = +(Number(s.value) + inc).toFixed(2);
            statChanges.push(`${s.name} +${inc}`);
          }
        }
        const hpGain = Number(char.hp.growth) || 0;
        const mpGain = Number(char.mp.growth) || 0;
        char.hp.max += hpGain;
        char.mp.max += mpGain;
        if (state.settings.autoHeal) {
          char.hp.current = char.hp.max;
          char.mp.current = char.mp.max;
        }
        details.push({ from: oldLevel, to: char.level, statChanges, hpGain, mpGain });
        char.journal.unshift({
          timestamp: now(),
          type: 'levelup',
          message: `Reached Lv ${char.level} (+${hpGain} HP, +${mpGain} MP, ${statChanges.join(', ')})`,
        });
        needed = expToNext(char);
        // safety stop
        if (char.level > 999) break;
      }
    }
    char.updatedAt = now();
    return { levels, totalGained: Math.round(amount), details, startLevel };
  }

  // ---------- Persistence wrapper ----------
  function commit() {
    const c = getActive();
    if (c) c.updatedAt = now();
    saveState();
  }

  // ============================================================
  // RENDERING
  // ============================================================
  function render() {
    const c = getActive();
    const hasAny = Object.keys(state.characters).length > 0;
    $('#empty-state').hidden = !!c;
    $('#status-view').hidden = !c;
    if (!hasAny && !c) {
      $('#empty-state').hidden = false;
      $('#status-view').hidden = true;
    }
    renderCharacterList();
    if (c) {
      renderStatusTab(c);
      renderSkillsTab(c);
      renderInventoryTab(c);
      renderTitlesTab(c);
      renderQuestsTab(c);
      renderCombatTab(c);
      renderJournalTab(c);
      $('#header-name').textContent = c.name || 'Unnamed';
    } else {
      $('#header-name').textContent = 'Status Panel';
    }
  }

  function renderCharacterList() {
    const list = $('#character-list');
    list.innerHTML = '';
    const chars = Object.values(state.characters).sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''));
    if (!chars.length) {
      list.innerHTML = `<div class="hint" style="text-align:center;padding:20px 8px;">No characters yet.</div>`;
      return;
    }
    for (const c of chars) {
      const el = document.createElement('div');
      el.className = 'character-item' + (c.id === state.activeCharacterId ? ' active' : '');
      const initials = (c.name || '?').trim().slice(0, 2).toUpperCase();
      el.innerHTML = `
        <div class="character-avatar">${c.avatar ? `<img src="${escapeHtml(c.avatar)}" alt="">` : escapeHtml(initials)}</div>
        <div class="character-meta">
          <div class="character-meta-name">${escapeHtml(c.name || 'Unnamed')}</div>
          <div class="character-meta-sub">Lv ${c.level} · ${escapeHtml(c.job || '—')}</div>
        </div>
      `;
      el.addEventListener('click', () => {
        state.activeCharacterId = c.id;
        commit();
        render();
        closeDrawer();
      });
      list.appendChild(el);
    }
  }

  function renderStatusTab(c) {
    $('#char-name').value = c.name || '';
    $('#char-job').value = c.job || '';
    $('#char-job-level').value = c.jobLevel || 0;
    $('#char-level').textContent = c.level; // read-only display
    const need = expToNext(c);
    $('#exp-text').textContent = `${c.currentExp} / ${need} EXP`;
    $('#exp-remaining').textContent = `${need - c.currentExp} to next`;
    const pct = clamp((c.currentExp / Math.max(1, need)) * 100, 0, 100);
    $('#exp-fill').style.width = pct + '%';

    $('#hp-cur').textContent = c.hp.current;
    $('#hp-max').textContent = c.hp.max;
    $('#hp-fill').style.width = clamp((c.hp.current / Math.max(1, c.hp.max)) * 100, 0, 100) + '%';
    $('#mp-cur').textContent = c.mp.current;
    $('#mp-max').textContent = c.mp.max;
    $('#mp-fill').style.width = clamp((c.mp.current / Math.max(1, c.mp.max)) * 100, 0, 100) + '%';

    $('#combat-power').textContent = computeCombatPower(c).toLocaleString();

    // Stats
    const list = $('#stat-list');
    list.innerHTML = '';
    for (const s of c.stats) {
      const row = document.createElement('div');
      row.className = 'stat-row';
      row.dataset.statId = s.id;
      const bonus = getStatBonus(c, s.name);
      row.innerHTML = `
        <input class="stat-name" value="${escapeHtml(s.name)}" />
        <input class="stat-value" type="number" step="0.01" value="${s.value}" />
        ${bonus ? `<span class="stat-bonus">+${bonus}</span>` : ''}
        <div class="stat-growth-wrap">
          <span>per Lv</span>
          <input class="stat-growth" type="number" step="0.1" value="${s.growth}" />
        </div>
        <button class="mini-btn danger" data-action="delete-stat">✕</button>
      `;
      const [nameInput, valueInput, , , growthInput] = [];
      const nameEl = row.querySelector('.stat-name');
      const valueEl = row.querySelector('.stat-value');
      const growthEl = row.querySelector('.stat-growth');
      nameEl.addEventListener('change', e => {
        s.name = (e.target.value || 'STAT').toUpperCase().slice(0, 12);
        e.target.value = s.name;
        commit(); render();
      });
      valueEl.addEventListener('change', e => {
        s.value = Number(e.target.value) || 0;
        commit(); render();
      });
      growthEl.addEventListener('change', e => {
        s.growth = Number(e.target.value) || 0;
        commit();
      });
      row.querySelector('[data-action=delete-stat]').addEventListener('click', () => {
        confirmModal(`Delete stat "${s.name}"?`, () => {
          c.stats = c.stats.filter(st => st.id !== s.id);
          commit(); render();
        });
      });
      list.appendChild(row);
    }

    // EXP curve config
    const mode = c.expCurve.mode || 'fixed';
    $('#exp-mode').value = mode;
    $('#formula-config').hidden = mode !== 'formula';
    $('#table-config').hidden = mode !== 'table';
    if (mode === 'formula') {
      $('#exp-base').value = c.expCurve.base || 100;
      $('#exp-exponent').value = c.expCurve.exponent || 2;
      $('#exp-flat').value = c.expCurve.flat || 10;
    }
    $('#preview-2').textContent = expRequiredForLevel(c, 2).toLocaleString();
    $('#preview-5').textContent = expRequiredForLevel(c, 5).toLocaleString();
    $('#preview-10').textContent = expRequiredForLevel(c, 10).toLocaleString();
    $('#preview-25').textContent = expRequiredForLevel(c, 25).toLocaleString();

    // Exp table
    const tbl = $('#exp-table');
    tbl.innerHTML = '';
    const entries = Object.entries(c.expCurve.table || {}).sort((a, b) => parseInt(a[0]) - parseInt(b[0]));
    if (!entries.length && mode === 'table') {
      tbl.innerHTML = `<div class="hint">No entries — click below to add one.</div>`;
    }
    for (const [lv, cost] of entries) {
      const row = document.createElement('div');
      row.className = 'exp-table-row';
      row.innerHTML = `
        <label>Lv</label>
        <input type="number" min="2" value="${lv}" class="lv-input" />
        <label>cost</label>
        <input type="number" min="1" value="${cost}" class="cost-input" />
        <button class="mini-btn danger">✕</button>
      `;
      row.querySelector('.lv-input').addEventListener('change', e => {
        const newLv = parseInt(e.target.value, 10);
        const oldCost = c.expCurve.table[lv];
        delete c.expCurve.table[lv];
        if (newLv >= 2) c.expCurve.table[newLv] = oldCost;
        commit(); render();
      });
      row.querySelector('.cost-input').addEventListener('change', e => {
        c.expCurve.table[lv] = Number(e.target.value) || 1;
        commit(); render();
      });
      row.querySelector('.mini-btn').addEventListener('click', () => {
        delete c.expCurve.table[lv];
        commit(); render();
      });
      tbl.appendChild(row);
    }

    // HP / MP growth + CP formula
    $('#hp-growth').value = c.hp.growth;
    $('#mp-growth').value = c.mp.growth;
    $('#cp-formula').value = c.cpFormula || '';
  }

  function renderSkillsTab(c) {
    const list = $('#skill-list');
    list.innerHTML = '';
    if (!c.skills.length) {
      list.innerHTML = `<div class="hint" style="text-align:center;padding:20px;">No skills yet. Add one to begin.</div>`;
      return;
    }
    for (const s of c.skills) {
      const card = document.createElement('div');
      card.className = 'skill-card' + (s.currentCooldown > 0 ? ' cooldown' : '');
      card.innerHTML = `
        <div class="skill-card-head">
          <input class="skill-name" value="${escapeHtml(s.name)}" />
          <span class="skill-level-pill">Lv ${s.level}</span>
        </div>
        <div class="skill-meta">
          <span>MP: <span class="v">${s.mpCost}</span></span>
          <span>CD: <span class="cd">${s.cooldown}t</span></span>
          ${s.currentCooldown > 0 ? `<span>⏳ <span class="cd">${s.currentCooldown}t left</span></span>` : ''}
        </div>
        <textarea class="skill-desc" placeholder="Description / effect…">${escapeHtml(s.description || '')}</textarea>
        <div class="skill-actions">
          <button class="mini-btn" data-a="use">⚔ Use (-${s.mpCost} MP)</button>
          <button class="mini-btn" data-a="lvup">↑ Level Up</button>
          <button class="mini-btn" data-a="lvdn">↓ Level Down</button>
          <button class="mini-btn" data-a="edit">✎ Stats</button>
          <button class="mini-btn danger" data-a="del">✕ Delete</button>
        </div>
      `;
      card.querySelector('.skill-name').addEventListener('change', e => {
        s.name = e.target.value.trim() || 'Skill';
        commit(); renderSkillsTab(c);
      });
      card.querySelector('.skill-desc').addEventListener('change', e => {
        s.description = e.target.value;
        commit();
      });
      card.querySelector('[data-a=use]').addEventListener('click', () => {
        if (c.mp.current < s.mpCost) { toast('Not enough MP.', 'error'); return; }
        if (s.currentCooldown > 0) { toast(`On cooldown (${s.currentCooldown}t left).`, 'error'); return; }
        c.mp.current -= s.mpCost;
        s.currentCooldown = s.cooldown;
        c.journal.unshift({ timestamp: now(), type: 'combat', message: `Used ${s.name} (-${s.mpCost} MP)` });
        toast(`${s.name} cast! -${s.mpCost} MP`, 'success');
        haptic();
        commit(); render();
      });
      card.querySelector('[data-a=lvup]').addEventListener('click', () => {
        s.level += 1; commit(); renderSkillsTab(c);
      });
      card.querySelector('[data-a=lvdn]').addEventListener('click', () => {
        s.level = Math.max(1, s.level - 1); commit(); renderSkillsTab(c);
      });
      card.querySelector('[data-a=edit]').addEventListener('click', () => editSkillModal(c, s));
      card.querySelector('[data-a=del]').addEventListener('click', () => {
        confirmModal(`Delete skill "${s.name}"?`, () => {
          c.skills = c.skills.filter(sk => sk.id !== s.id);
          commit(); renderSkillsTab(c);
        });
      });
      list.appendChild(card);
    }
  }

  function renderInventoryTab(c) {
    const grid = $('#equip-grid');
    grid.innerHTML = '';
    for (const slot of EQUIP_SLOTS) {
      const itemId = c.inventory.equipped[slot];
      const item = c.inventory.items.find(it => it.id === itemId);
      const el = document.createElement('div');
      el.className = 'equip-slot' + (item ? ' equipped' : '');
      el.innerHTML = `
        <div class="equip-slot-label">${SLOT_LABELS[slot]}</div>
        ${item
          ? `<div class="equip-slot-item">${escapeHtml(item.name)}</div>`
          : `<div class="equip-slot-empty">— empty —</div>`}
      `;
      el.addEventListener('click', () => pickEquipModal(c, slot));
      grid.appendChild(el);
    }

    const list = $('#item-list');
    list.innerHTML = '';
    if (!c.inventory.items.length) {
      list.innerHTML = `<div class="hint" style="text-align:center;padding:14px;">No items. Add one to begin.</div>`;
      return;
    }
    for (const it of c.inventory.items) {
      const equipped = Object.values(c.inventory.equipped).includes(it.id);
      const card = document.createElement('div');
      card.className = 'item-card' + (equipped ? ' equipped' : '');
      const bonuses = (it.statBonuses || []).map(b =>
        `<span class="bonus-chip">${escapeHtml(b.statName)} +${b.value}</span>`
      ).join('');
      const hp = (it.hpBonus || 0) ? `<span class="bonus-chip hp">HP +${it.hpBonus}</span>` : '';
      const mp = (it.mpBonus || 0) ? `<span class="bonus-chip mp">MP +${it.mpBonus}</span>` : '';
      card.innerHTML = `
        <div class="item-head">
          <input class="item-name" value="${escapeHtml(it.name)}" />
          <select class="item-slot">
            ${EQUIP_SLOTS.map(s => `<option value="${s}" ${it.slot === s ? 'selected' : ''}>${SLOT_LABELS[s]}</option>`).join('')}
          </select>
        </div>
        <div class="item-bonuses">${bonuses}${hp}${mp}${!bonuses && !hp && !mp ? '<span class="hint">No bonuses</span>' : ''}</div>
        <div class="item-actions">
          <button class="mini-btn primary" data-a="${equipped ? 'unequip' : 'equip'}">${equipped ? '✓ Equipped — Unequip' : '⊕ Equip'}</button>
          <button class="mini-btn" data-a="edit">✎ Edit Bonuses</button>
          <button class="mini-btn danger" data-a="del">✕</button>
        </div>
      `;
      card.querySelector('.item-name').addEventListener('change', e => {
        it.name = e.target.value.trim() || 'Item';
        commit(); render();
      });
      card.querySelector('.item-slot').addEventListener('change', e => {
        // If switching slots while equipped, unequip from old slot
        for (const s of EQUIP_SLOTS) {
          if (c.inventory.equipped[s] === it.id) c.inventory.equipped[s] = null;
        }
        it.slot = e.target.value;
        commit(); render();
      });
      card.querySelector('[data-a=equip]')?.addEventListener('click', () => {
        // Equip — unequips anything currently in that slot
        c.inventory.equipped[it.slot] = it.id;
        c.journal.unshift({ timestamp: now(), type: 'equip', message: `Equipped ${it.name} (${SLOT_LABELS[it.slot]})` });
        toast(`Equipped ${it.name}`, 'success');
        commit(); render();
      });
      card.querySelector('[data-a=unequip]')?.addEventListener('click', () => {
        for (const s of EQUIP_SLOTS) {
          if (c.inventory.equipped[s] === it.id) c.inventory.equipped[s] = null;
        }
        commit(); render();
      });
      card.querySelector('[data-a=edit]').addEventListener('click', () => editBonusesModal(c, it, 'item'));
      card.querySelector('[data-a=del]').addEventListener('click', () => {
        confirmModal(`Delete item "${it.name}"?`, () => {
          c.inventory.items = c.inventory.items.filter(i => i.id !== it.id);
          for (const s of EQUIP_SLOTS) {
            if (c.inventory.equipped[s] === it.id) c.inventory.equipped[s] = null;
          }
          commit(); render();
        });
      });
      list.appendChild(card);
    }
  }

  function renderTitlesTab(c) {
    const list = $('#title-list');
    list.innerHTML = '';
    if (!c.titles.length) {
      list.innerHTML = `<div class="hint" style="text-align:center;padding:14px;">No titles. Add one when you unlock an achievement.</div>`;
      return;
    }
    for (const t of c.titles) {
      const card = document.createElement('div');
      card.className = 'title-card' + (t.equipped ? ' equipped' : '');
      const bonuses = (t.statBonuses || []).map(b =>
        `<span class="bonus-chip">${escapeHtml(b.statName)} +${b.value}</span>`
      ).join('');
      const hp = (t.hpBonus || 0) ? `<span class="bonus-chip hp">HP +${t.hpBonus}</span>` : '';
      const mp = (t.mpBonus || 0) ? `<span class="bonus-chip mp">MP +${t.mpBonus}</span>` : '';
      card.innerHTML = `
        <div class="title-head">
          <input class="title-name" value="${escapeHtml(t.name)}" />
          <label style="display:flex;gap:4px;align-items:center;font-size:11px;color:var(--text-dim)">
            <input type="checkbox" ${t.equipped ? 'checked' : ''} class="title-equipped" /> Active
          </label>
        </div>
        <textarea class="quest-desc" placeholder="Lore / how it was earned…">${escapeHtml(t.description || '')}</textarea>
        <div class="item-bonuses">${bonuses}${hp}${mp}${!bonuses && !hp && !mp ? '<span class="hint">No bonuses</span>' : ''}</div>
        <div class="item-actions">
          <button class="mini-btn" data-a="edit">✎ Edit Bonuses</button>
          <button class="mini-btn danger" data-a="del">✕ Delete</button>
        </div>
      `;
      card.querySelector('.title-name').addEventListener('change', e => {
        t.name = e.target.value.trim() || 'Title';
        commit(); render();
      });
      card.querySelector('.quest-desc').addEventListener('change', e => { t.description = e.target.value; commit(); });
      card.querySelector('.title-equipped').addEventListener('change', e => {
        t.equipped = e.target.checked;
        commit(); render();
      });
      card.querySelector('[data-a=edit]').addEventListener('click', () => editBonusesModal(c, t, 'title'));
      card.querySelector('[data-a=del]').addEventListener('click', () => {
        confirmModal(`Delete title "${t.name}"?`, () => {
          c.titles = c.titles.filter(x => x.id !== t.id);
          commit(); render();
        });
      });
      list.appendChild(card);
    }
  }

  function renderQuestsTab(c) {
    const active = $('#quest-list');
    const done = $('#quest-list-done');
    active.innerHTML = '';
    done.innerHTML = '';
    const activeQ = c.quests.filter(q => !q.completed);
    const doneQ = c.quests.filter(q => q.completed);
    if (!activeQ.length) active.innerHTML = `<div class="hint" style="text-align:center;padding:14px;">No active quests.</div>`;
    if (!doneQ.length) done.innerHTML = `<div class="hint" style="text-align:center;padding:8px;">No completed quests yet.</div>`;
    for (const q of activeQ) active.appendChild(buildQuestCard(c, q));
    for (const q of doneQ) done.appendChild(buildQuestCard(c, q));
  }

  function buildQuestCard(c, q) {
    const card = document.createElement('div');
    card.className = 'quest-card' + (q.completed ? ' completed' : '');
    card.innerHTML = `
      <div class="quest-head">
        <input class="quest-name" value="${escapeHtml(q.name)}" />
        <span class="quest-reward">+${q.expReward || 0} EXP</span>
      </div>
      <textarea class="quest-desc" placeholder="Quest details…">${escapeHtml(q.description || '')}</textarea>
      <div class="config-row" style="flex-direction:row;gap:8px;align-items:center;margin-top:6px;">
        <label style="margin:0;">EXP reward:</label>
        <input type="number" class="quest-exp" value="${q.expReward || 0}" min="0" style="max-width:120px;" />
      </div>
      <div class="quest-actions">
        ${q.completed
          ? `<button class="mini-btn" data-a="reopen">↩ Re-open</button>`
          : `<button class="mini-btn primary" data-a="complete">✓ Complete (+EXP)</button>`}
        <button class="mini-btn danger" data-a="del">✕ Delete</button>
      </div>
    `;
    card.querySelector('.quest-name').addEventListener('change', e => { q.name = e.target.value.trim() || 'Quest'; commit(); render(); });
    card.querySelector('.quest-desc').addEventListener('change', e => { q.description = e.target.value; commit(); });
    card.querySelector('.quest-exp').addEventListener('change', e => { q.expReward = Math.max(0, Number(e.target.value) || 0); commit(); render(); });
    card.querySelector('[data-a=complete]')?.addEventListener('click', () => {
      q.completed = true;
      c.journal.unshift({ timestamp: now(), type: 'quest', message: `Completed quest "${q.name}" (+${q.expReward} EXP)` });
      const result = awardExp(c, q.expReward || 0);
      commit(); render();
      celebrateExp(c, result);
    });
    card.querySelector('[data-a=reopen]')?.addEventListener('click', () => { q.completed = false; commit(); render(); });
    card.querySelector('[data-a=del]').addEventListener('click', () => {
      confirmModal(`Delete quest "${q.name}"?`, () => {
        c.quests = c.quests.filter(x => x.id !== q.id);
        commit(); render();
      });
    });
    return card;
  }

  function renderCombatTab(c) {
    // Combat input rows
    const list = $('#combat-input-list');
    if (!list.dataset.initialized) {
      list.dataset.initialized = '1';
      addCombatRow();
    }
    updateCombatTotals();

    // Enemy EXP config
    const ee = c.enemyExp || { mode: 'formula', formula: DEFAULT_ENEMY_FORMULA };
    const enemyMode = ee.mode || 'formula';
    const enemyFormulaEl = $('#enemy-formula-input');
    const enemyModeEl = $('#enemy-exp-mode');
    if (enemyFormulaEl) enemyFormulaEl.value = ee.formula || DEFAULT_ENEMY_FORMULA;
    if (enemyModeEl) enemyModeEl.value = enemyMode;
    const tblSection = $('#enemy-table-section');
    const formulaSection = $('#enemy-formula-section');
    if (tblSection) tblSection.hidden = enemyMode !== 'table';
    if (formulaSection) formulaSection.hidden = enemyMode !== 'formula';

    // Enemy table rows
    const tbl = $('#enemy-table');
    if (tbl) {
      tbl.innerHTML = '';
      const entries = Object.entries(ee.table || {}).sort((a, b) => parseInt(a[0]) - parseInt(b[0]));
      for (const [lv, exp] of entries) {
        const row = document.createElement('div');
        row.className = 'enemy-table-row';
        row.innerHTML = `
          <label>Lv</label>
          <input type="number" min="1" value="${lv}" class="lv-input" />
          <label>EXP</label>
          <input type="number" min="0" value="${exp}" class="exp-input" />
          <button class="mini-btn danger">✕</button>
        `;
        row.querySelector('.lv-input').addEventListener('change', e => {
          const newLv = parseInt(e.target.value, 10);
          const oldExp = ee.table[lv];
          delete ee.table[lv];
          if (newLv >= 1) ee.table[newLv] = oldExp;
          commit(); render();
        });
        row.querySelector('.exp-input').addEventListener('change', e => {
          ee.table[lv] = Number(e.target.value) || 0;
          commit(); render();
        });
        row.querySelector('.mini-btn').addEventListener('click', () => {
          delete ee.table[lv];
          commit(); render();
        });
        tbl.appendChild(row);
      }
    // Enemy formula preview
    const pvLevels = [1, 5, 10, 25];
    pvLevels.forEach(lv => {
      const el = $(`#epv-${lv}`);
      if (el) el.textContent = expFromEnemyLevel(c, lv).toLocaleString();
    });
  }(level = 1, count = 1) {
    const c = getActive();
    if (!c) return;
    const list = $('#combat-input-list');
    const row = document.createElement('div');
    row.className = 'combat-input-row';
    row.innerHTML = `
      <label style="min-width:24px;">Lv</label>
      <input type="number" class="enemy-lv" min="1" value="${level}" />
      <label style="min-width:36px;">× Def</label>
      <input type="number" class="enemy-count" min="0" value="${count}" />
      <span class="exp-preview">+0 EXP</span>
      <button class="mini-btn danger remove-row" title="Remove">✕</button>
    `;
    list.appendChild(row);
    row.querySelector('.enemy-lv').addEventListener('input', updateCombatTotals);
    row.querySelector('.enemy-count').addEventListener('input', updateCombatTotals);
    row.querySelector('.remove-row').addEventListener('click', () => {
      row.remove(); updateCombatTotals();
    });
    updateCombatTotals();
  }

  function updateCombatTotals() {
    const c = getActive();
    if (!c) return;
    let total = 0;
    for (const row of $$('#combat-input-list .combat-input-row')) {
      const lv = parseInt(row.querySelector('.enemy-lv').value, 10) || 0;
      const count = parseInt(row.querySelector('.enemy-count').value, 10) || 0;
      const expEach = expFromEnemyLevel(c, lv);
      const sub = expEach * count;
      row.querySelector('.exp-preview').textContent = `+${sub.toLocaleString()} EXP  (${expEach}/each)`;
      total += sub;
    }
    $('#combat-total').textContent = total.toLocaleString();
  }

  function renderJournalTab(c) {
    const list = $('#journal-list');
    list.innerHTML = '';
    const sorted = [...c.journal].sort((a, b) => (b.timestamp || '').localeCompare(a.timestamp || ''));
    if (!sorted.length) {
      list.innerHTML = `<div class="hint" style="text-align:center;padding:14px;">Journal is empty.</div>`;
      return;
    }
    for (const e of sorted.slice(0, 200)) {
      const el = document.createElement('div');
      el.className = `journal-entry ${e.type || 'manual'}`;
      el.innerHTML = `
        <div class="journal-time">${formatTime(e.timestamp)} · ${e.type}</div>
        <div>${escapeHtml(e.message)}</div>
      `;
      list.appendChild(el);
    }
  }

  function formatTime(iso) {
    try {
      const d = new Date(iso);
      return d.toLocaleString();
    } catch { return iso || ''; }
  }

  // ============================================================
  // INTERACTIONS / EVENT WIRING
  // ============================================================
  let _wired = false;
  function wireUp() {
    if (_wired) return; // idempotent — DOMContentLoaded may fire more than once in some hosts
    _wired = true;
    // Drawer
    $('#open-drawer').addEventListener('click', openDrawer);
    $('#close-drawer').addEventListener('click', closeDrawer);
    $('#drawer-backdrop').addEventListener('click', closeDrawer);
    $('#new-character').addEventListener('click', () => createNewCharacter());
    $('#create-first').addEventListener('click', () => createNewCharacter());

    // Settings
    $('#open-settings').addEventListener('click', openSettings);
    $('#close-settings').addEventListener('click', () => $('#settings-modal').hidden = true);
    $('#setting-sound').addEventListener('change', e => { state.settings.sound = e.target.checked; saveState(); });
    $('#setting-haptic').addEventListener('change', e => { state.settings.haptic = e.target.checked; saveState(); });
    $('#setting-autoheal').addEventListener('change', e => { state.settings.autoHeal = e.target.checked; saveState(); });
    $('#wipe-all').addEventListener('click', () => {
      confirmModal('Erase ALL characters and settings? This cannot be undone.', () => {
        state = { schemaVersion: SCHEMA_VERSION, activeCharacterId: null, characters: {}, settings: { sound: true, haptic: true, autoHeal: true } };
        saveState(); render(); $('#settings-modal').hidden = true;
        toast('All data erased.', 'success');
      });
    });
    $('#export-current').addEventListener('click', exportCurrentCharacter);

    // Export / Import
    $('#export-all').addEventListener('click', exportAll);
    $('#import-all').addEventListener('click', () => $('#import-file').click());
    $('#import-file').addEventListener('change', handleImport);

    // Tabs
    $$('.tab').forEach(tab => tab.addEventListener('click', () => {
      $$('.tab').forEach(t => t.classList.remove('active'));
      $$('.tab-panel').forEach(p => p.classList.remove('active'));
      tab.classList.add('active');
      $(`.tab-panel[data-panel="${tab.dataset.tab}"]`).classList.add('active');
    }));

    // Status panel inputs
    bind('#char-name', 'change', e => { const c = getActive(); if (c) { c.name = e.target.value || 'Unnamed'; commit(); render(); } });
    bind('#char-job', 'change', e => { const c = getActive(); if (c) { c.job = e.target.value; commit(); render(); } });
    bind('#char-job-level', 'change', e => { const c = getActive(); if (c) { c.jobLevel = Math.max(0, parseInt(e.target.value, 10) || 0); commit(); render(); } });
    // NOTE: char-level is display-only — level can only change via level-ups

    // Vital controls (HP/MP +/-)
    document.addEventListener('click', e => {
      const btn = e.target.closest('[data-vital]');
      if (!btn) return;
      const c = getActive(); if (!c) return;
      const vital = btn.dataset.vital;
      if (btn.dataset.full) {
        c[vital].current = c[vital].max;
      } else {
        const delta = parseInt(btn.dataset.delta, 10) || 0;
        c[vital].current = clamp(c[vital].current + delta, 0, c[vital].max);
      }
      commit(); render();
    });

    // Add stat
    $('#add-stat').addEventListener('click', () => {
      const c = getActive(); if (!c) return;
      c.stats.push({ id: uid(), name: 'NEW', value: 10, growth: 1 });
      commit(); render();
    });

    // EXP curve
    bind('#exp-mode', 'change', e => { const c = getActive(); if (c) { c.expCurve.mode = e.target.value; commit(); render(); } });
    bind('#exp-base', 'change', e => { const c = getActive(); if (c) { c.expCurve.base = Math.max(1, Number(e.target.value) || 1); commit(); render(); } });
    bind('#exp-exponent', 'change', e => { const c = getActive(); if (c) { c.expCurve.exponent = Math.max(0.1, Number(e.target.value) || 2); commit(); render(); } });
    bind('#exp-flat', 'change', e => { const c = getActive(); if (c) { c.expCurve.flat = Math.max(0, Number(e.target.value) || 0); commit(); render(); } });
    $('#add-exp-row').addEventListener('click', () => {
      const c = getActive(); if (!c) return;
      // Suggest next level: max defined + 1, default 2
      const keys = Object.keys(c.expCurve.table || {}).map(k => parseInt(k, 10));
      const next = keys.length ? Math.max(...keys) + 1 : 2;
      c.expCurve.table[next] = 100;
      commit(); render();
    });

    // HP/MP growth + CP formula
    bind('#hp-growth', 'change', e => { const c = getActive(); if (c) { c.hp.growth = Number(e.target.value) || 0; commit(); render(); } });
    bind('#mp-growth', 'change', e => { const c = getActive(); if (c) { c.mp.growth = Number(e.target.value) || 0; commit(); render(); } });
    bind('#cp-formula', 'change', e => { const c = getActive(); if (c) { c.cpFormula = e.target.value; commit(); render(); } });

    // Avatar
    bind('#avatar-input', 'change', async e => {
      const c = getActive(); if (!c) return;
      const file = e.target.files[0];
      if (!file) return;
      try {
        const b64 = await resizeImageToDataURL(file, 256);
        c.avatar = b64; commit(); render();
      } catch (err) {
        toast('Failed to load image.', 'error');
      }
      e.target.value = '';
    });
    $('#clear-avatar').addEventListener('click', () => {
      const c = getActive(); if (!c) return;
      c.avatar = null; commit(); render();
    });

    // Duplicate / delete character
    $('#duplicate-character').addEventListener('click', () => {
      const c = getActive(); if (!c) return;
      const copy = JSON.parse(JSON.stringify(c));
      copy.id = uid();
      copy.name = (c.name || 'Hero') + ' (copy)';
      copy.createdAt = now();
      copy.updatedAt = now();
      // Reassign nested ids so editing one doesn't affect the other
      copy.stats = copy.stats.map(s => ({ ...s, id: uid() }));
      copy.skills = copy.skills.map(s => ({ ...s, id: uid() }));
      const idMap = {};
      copy.inventory.items = copy.inventory.items.map(it => { const nid = uid(); idMap[it.id] = nid; return { ...it, id: nid }; });
      for (const slot of EQUIP_SLOTS) {
        if (copy.inventory.equipped[slot]) copy.inventory.equipped[slot] = idMap[copy.inventory.equipped[slot]] || null;
      }
      copy.titles = copy.titles.map(t => ({ ...t, id: uid() }));
      copy.quests = copy.quests.map(q => ({ ...q, id: uid() }));
      state.characters[copy.id] = copy;
      state.activeCharacterId = copy.id;
      saveState(); render();
      toast(`Duplicated as ${copy.name}.`, 'success');
    });
    $('#delete-character').addEventListener('click', () => {
      const c = getActive(); if (!c) return;
      confirmModal(`Delete "${c.name}"? This cannot be undone.`, () => {
        delete state.characters[c.id];
        const remaining = Object.keys(state.characters);
        state.activeCharacterId = remaining[0] || null;
        saveState(); render();
        toast('Character deleted.', 'success');
      });
    });

    // Skills
    $('#add-skill').addEventListener('click', () => {
      const c = getActive(); if (!c) return;
      c.skills.push({
        id: uid(), name: 'New Skill', level: 1,
        mpCost: 5, cooldown: 1, currentCooldown: 0,
        description: '',
      });
      commit(); render();
    });

    // Inventory
    $('#add-item').addEventListener('click', () => {
      const c = getActive(); if (!c) return;
      c.inventory.items.push({
        id: uid(), name: 'New Item', slot: 'weapon',
        statBonuses: [], hpBonus: 0, mpBonus: 0,
      });
      commit(); render();
    });

    // Titles
    $('#add-title').addEventListener('click', () => {
      const c = getActive(); if (!c) return;
      c.titles.push({
        id: uid(), name: 'New Title', description: '',
        equipped: false, statBonuses: [], hpBonus: 0, mpBonus: 0,
      });
      commit(); render();
    });

    // Quests
    $('#add-quest').addEventListener('click', () => {
      const c = getActive(); if (!c) return;
      c.quests.push({ id: uid(), name: 'New Quest', description: '', expReward: 100, completed: false });
      commit(); render();
    });

    // Combat
    $('#add-combat-row').addEventListener('click', () => addCombatRow());
    $('#clear-combat').addEventListener('click', () => {
      $('#combat-input-list').innerHTML = '';
      delete $('#combat-input-list').dataset.initialized;
      addCombatRow();
      updateCombatTotals();
    });
    $('#apply-combat').addEventListener('click', () => {
      const c = getActive(); if (!c) return;
      let total = 0;
      const rows = [];
      for (const row of $$('#combat-input-list .combat-input-row')) {
        const lv = parseInt(row.querySelector('.enemy-lv').value, 10) || 0;
        const count = parseInt(row.querySelector('.enemy-count').value, 10) || 0;
        if (!count) continue;
        const exp = expFromEnemyLevel(c, lv) * count;
        total += exp;
        rows.push(`Lv${lv} ×${count} (${exp} EXP)`);
        // tick down skill cooldowns each "battle" — each row counts as 1 turn worth
        for (const sk of c.skills) {
          if (sk.currentCooldown > 0) sk.currentCooldown = Math.max(0, sk.currentCooldown - 1);
        }
      }
      if (!total) { toast('No enemies entered.', 'error'); return; }
      c.journal.unshift({ timestamp: now(), type: 'combat', message: `Defeated ${rows.join(', ')} — gained ${total} EXP.` });
      const result = awardExp(c, total);
      commit(); render();
      celebrateExp(c, result);
      // Reset combat input
      $('#combat-input-list').innerHTML = '';
      delete $('#combat-input-list').dataset.initialized;
      addCombatRow();
    });

    $('#add-enemy-row').addEventListener('click', () => {
      const c = getActive(); if (!c) return;
      if (!c.enemyExp) c.enemyExp = { mode: 'table', formula: DEFAULT_ENEMY_FORMULA, table: {} };
      c.enemyExp.mode = 'table';
      const keys = Object.keys(c.enemyExp.table || {}).map(k => parseInt(k, 10));
      const next = keys.length ? Math.max(...keys) + 5 : 1;
      c.enemyExp.table[next] = Math.round(10 * next * next);
      commit(); render();
    });

    // Enemy EXP formula / mode controls
    bind('#enemy-exp-mode', 'change', e => {
      const c = getActive(); if (!c) return;
      if (!c.enemyExp) c.enemyExp = { mode: 'formula', formula: DEFAULT_ENEMY_FORMULA, table: {} };
      c.enemyExp.mode = e.target.value;
      commit(); render();
    });
    bind('#enemy-formula-input', 'change', e => {
      const c = getActive(); if (!c) return;
      if (!c.enemyExp) c.enemyExp = { mode: 'formula', formula: DEFAULT_ENEMY_FORMULA, table: {} };
      c.enemyExp.formula = e.target.value.trim() || DEFAULT_ENEMY_FORMULA;
      commit(); render();
    });

    // Journal
    $('#add-journal').addEventListener('click', () => {
      promptModal('Journal entry', 'Note', '', txt => {
        if (!txt) return;
        const c = getActive(); if (!c) return;
        c.journal.unshift({ timestamp: now(), type: 'manual', message: txt });
        commit(); render();
      });
    });

    // Level up overlay close
    $('#levelup-close').addEventListener('click', () => $('#levelup-overlay').hidden = true);
  }

  function bind(sel, ev, fn) {
    const el = $(sel);
    if (el) el.addEventListener(ev, fn);
  }

  function openDrawer() {
    $('#drawer').classList.add('open');
    $('#drawer-backdrop').hidden = false;
  }
  function closeDrawer() {
    $('#drawer').classList.remove('open');
    $('#drawer-backdrop').hidden = true;
  }
  function openSettings() {
    $('#setting-sound').checked = !!state.settings.sound;
    $('#setting-haptic').checked = !!state.settings.haptic;
    $('#setting-autoheal').checked = !!state.settings.autoHeal;
    $('#settings-modal').hidden = false;
  }

  function createNewCharacter() {
    promptModal('New Character', 'Character name', 'Hero', name => {
      if (!name) return;
      const c = makeCharacter(name);
      state.characters[c.id] = c;
      state.activeCharacterId = c.id;
      saveState(); render(); closeDrawer();
      toast(`Created "${c.name}".`, 'success');
    });
  }

  // ============================================================
  // MODALS
  // ============================================================
  function confirmModal(message, onYes) {
    const modal = $('#prompt-modal');
    $('#prompt-title').textContent = 'Confirm';
    $('#prompt-body').innerHTML = `<p>${escapeHtml(message)}</p>`;
    $('#prompt-ok').textContent = 'Yes';
    modal.hidden = false;
    const close = () => { modal.hidden = true; cleanup(); };
    const ok = () => { close(); onYes(); };
    const cleanup = () => {
      $('#prompt-ok').removeEventListener('click', ok);
      $('#prompt-cancel').removeEventListener('click', close);
      $('#prompt-cancel-2').removeEventListener('click', close);
    };
    $('#prompt-ok').addEventListener('click', ok);
    $('#prompt-cancel').addEventListener('click', close);
    $('#prompt-cancel-2').addEventListener('click', close);
  }

  function promptModal(title, label, defaultValue, onOk) {
    const modal = $('#prompt-modal');
    $('#prompt-title').textContent = title;
    $('#prompt-body').innerHTML = `
      <label style="color:var(--text-dim);font-size:12px;">${escapeHtml(label)}</label>
      <input id="prompt-input" type="text" value="${escapeHtml(defaultValue)}"
        style="width:100%;background:rgba(0,0,0,0.4);border:1px solid var(--frame);border-radius:6px;color:var(--text);padding:10px;font-size:14px;" />
    `;
    $('#prompt-ok').textContent = 'OK';
    modal.hidden = false;
    setTimeout(() => $('#prompt-input').focus(), 50);
    const close = () => { modal.hidden = true; cleanup(); };
    const ok = () => {
      const val = $('#prompt-input').value.trim();
      close(); onOk(val);
    };
    const cleanup = () => {
      $('#prompt-ok').removeEventListener('click', ok);
      $('#prompt-cancel').removeEventListener('click', close);
      $('#prompt-cancel-2').removeEventListener('click', close);
    };
    $('#prompt-ok').addEventListener('click', ok);
    $('#prompt-cancel').addEventListener('click', close);
    $('#prompt-cancel-2').addEventListener('click', close);
  }

  function editSkillModal(c, s) {
    const modal = $('#prompt-modal');
    $('#prompt-title').textContent = `Edit "${s.name}"`;
    $('#prompt-body').innerHTML = `
      <div class="config-row"><label>Skill Level</label><input id="ed-lv" type="number" min="1" value="${s.level}" /></div>
      <div class="config-row"><label>MP Cost</label><input id="ed-mp" type="number" min="0" value="${s.mpCost}" /></div>
      <div class="config-row"><label>Cooldown (turns)</label><input id="ed-cd" type="number" min="0" value="${s.cooldown}" /></div>
      <div class="config-row"><label>Current Cooldown</label><input id="ed-ccd" type="number" min="0" value="${s.currentCooldown || 0}" /></div>
    `;
    $('#prompt-ok').textContent = 'Save';
    modal.hidden = false;
    const close = () => { modal.hidden = true; cleanup(); };
    const ok = () => {
      s.level = Math.max(1, parseInt($('#ed-lv').value, 10) || 1);
      s.mpCost = Math.max(0, parseInt($('#ed-mp').value, 10) || 0);
      s.cooldown = Math.max(0, parseInt($('#ed-cd').value, 10) || 0);
      s.currentCooldown = Math.max(0, parseInt($('#ed-ccd').value, 10) || 0);
      close(); commit(); render();
    };
    const cleanup = () => {
      $('#prompt-ok').removeEventListener('click', ok);
      $('#prompt-cancel').removeEventListener('click', close);
      $('#prompt-cancel-2').removeEventListener('click', close);
    };
    $('#prompt-ok').addEventListener('click', ok);
    $('#prompt-cancel').addEventListener('click', close);
    $('#prompt-cancel-2').addEventListener('click', close);
  }

  function editBonusesModal(c, obj, kind /* 'item' | 'title' */) {
    const modal = $('#prompt-modal');
    $('#prompt-title').textContent = `Edit bonuses — ${obj.name}`;
    const body = $('#prompt-body');

    const renderBody = () => {
      const bonuses = obj.statBonuses || (obj.statBonuses = []);
      const statOptions = c.stats.map(s => `<option value="${escapeHtml(s.name)}">${escapeHtml(s.name)}</option>`).join('');
      body.innerHTML = `
        <div class="config-row" style="flex-direction:row;gap:8px;align-items:center;">
          <label style="margin:0;">HP bonus</label>
          <input id="ed-hp" type="number" value="${obj.hpBonus || 0}" style="max-width:100px" />
          <label style="margin:0;">MP bonus</label>
          <input id="ed-mp" type="number" value="${obj.mpBonus || 0}" style="max-width:100px" />
        </div>
        <div class="bonus-editor">
          <div class="hint">Stat bonuses:</div>
          ${bonuses.map((b, i) => `
            <div class="bonus-editor-row" data-i="${i}">
              <select class="b-stat">
                ${statOptions.replace(`value="${escapeHtml(b.statName)}"`, `value="${escapeHtml(b.statName)}" selected`)}
              </select>
              <input class="b-val" type="number" value="${b.value}" placeholder="+0" />
              <button class="mini-btn danger b-del">✕</button>
            </div>
          `).join('') || '<div class="hint">No stat bonuses yet.</div>'}
          <button class="mini-btn primary" id="add-bonus">+ Add Stat Bonus</button>
        </div>
      `;
      body.querySelectorAll('.bonus-editor-row').forEach(row => {
        const i = parseInt(row.dataset.i, 10);
        row.querySelector('.b-stat').addEventListener('change', e => { bonuses[i].statName = e.target.value; });
        row.querySelector('.b-val').addEventListener('change', e => { bonuses[i].value = Number(e.target.value) || 0; });
        row.querySelector('.b-del').addEventListener('click', () => { bonuses.splice(i, 1); renderBody(); });
      });
      body.querySelector('#add-bonus').addEventListener('click', () => {
        bonuses.push({ statName: c.stats[0]?.name || 'STR', value: 1 });
        renderBody();
      });
    };
    renderBody();

    $('#prompt-ok').textContent = 'Save';
    modal.hidden = false;
    const close = () => { modal.hidden = true; cleanup(); };
    const ok = () => {
      obj.hpBonus = Number($('#ed-hp').value) || 0;
      obj.mpBonus = Number($('#ed-mp').value) || 0;
      close(); commit(); render();
    };
    const cleanup = () => {
      $('#prompt-ok').removeEventListener('click', ok);
      $('#prompt-cancel').removeEventListener('click', close);
      $('#prompt-cancel-2').removeEventListener('click', close);
    };
    $('#prompt-ok').addEventListener('click', ok);
    $('#prompt-cancel').addEventListener('click', close);
    $('#prompt-cancel-2').addEventListener('click', close);
  }

  function pickEquipModal(c, slot) {
    const modal = $('#prompt-modal');
    $('#prompt-title').textContent = `Equip — ${SLOT_LABELS[slot]}`;
    const candidates = c.inventory.items.filter(it => it.slot === slot);
    const body = $('#prompt-body');
    if (!candidates.length) {
      body.innerHTML = `<div class="hint">No items for this slot. Add one in the Inventory section first.</div>`;
    } else {
      body.innerHTML = candidates.map(it => `
        <button class="btn btn-ghost full" data-id="${it.id}" style="text-align:left;">
          <strong>${escapeHtml(it.name)}</strong>
          ${(it.statBonuses || []).map(b => `<span class="bonus-chip" style="margin-left:6px;">${escapeHtml(b.statName)} +${b.value}</span>`).join('')}
          ${(it.hpBonus || 0) ? `<span class="bonus-chip hp" style="margin-left:6px;">HP +${it.hpBonus}</span>` : ''}
          ${(it.mpBonus || 0) ? `<span class="bonus-chip mp" style="margin-left:6px;">MP +${it.mpBonus}</span>` : ''}
        </button>
      `).join('') + (c.inventory.equipped[slot] ? `<button class="btn btn-danger full" data-clear="1">Unequip current</button>` : '');
    }
    modal.hidden = false;
    const handleClick = e => {
      const btn = e.target.closest('button');
      if (!btn) return;
      if (btn.dataset.clear) {
        c.inventory.equipped[slot] = null;
      } else if (btn.dataset.id) {
        c.inventory.equipped[slot] = btn.dataset.id;
        const it = c.inventory.items.find(x => x.id === btn.dataset.id);
        c.journal.unshift({ timestamp: now(), type: 'equip', message: `Equipped ${it.name} (${SLOT_LABELS[slot]})` });
      } else return;
      close(); commit(); render();
    };
    const close = () => { modal.hidden = true; body.removeEventListener('click', handleClick); $('#prompt-cancel').removeEventListener('click', close); $('#prompt-cancel-2').removeEventListener('click', close); };
    body.addEventListener('click', handleClick);
    $('#prompt-cancel').addEventListener('click', close);
    $('#prompt-cancel-2').addEventListener('click', close);
    $('#prompt-ok').onclick = close;
  }

  // ============================================================
  // EXPORT / IMPORT
  // ============================================================
  function exportAll() {
    const payload = JSON.stringify(state, null, 2);
    downloadFile(`status-panel-backup-${Date.now()}.json`, payload);
    toast('Backup downloaded.', 'success');
  }
  function exportCurrentCharacter() {
    const c = getActive();
    if (!c) { toast('No character selected.', 'error'); return; }
    const payload = JSON.stringify({ schemaVersion: SCHEMA_VERSION, character: c }, null, 2);
    downloadFile(`${(c.name || 'character').replace(/[^\w]+/g, '-')}-${Date.now()}.json`, payload);
    toast('Character exported.', 'success');
  }
  function downloadFile(name, content) {
    const blob = new Blob([content], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = name;
    document.body.appendChild(a); a.click();
    setTimeout(() => { document.body.removeChild(a); URL.revokeObjectURL(url); }, 100);
  }
  function handleImport(e) {
    const file = e.target.files[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const parsed = JSON.parse(reader.result);
        if (parsed.character) {
          // single-character payload
          const c = parsed.character;
          c.id = uid(); // ensure no collision
          state.characters[c.id] = c;
          state.activeCharacterId = c.id;
          saveState(); render();
          toast(`Imported ${c.name}.`, 'success');
        } else if (parsed.characters) {
          // Offer Replace / Merge / Cancel via a small custom modal
          importChoiceModal(parsed);
        } else {
          toast('File format not recognized.', 'error');
        }
      } catch (err) {
        toast('Invalid JSON file.', 'error');
      }
      e.target.value = '';
    };
    reader.readAsText(file);
  }
  function importChoiceModal(parsed) {
    const modal = $('#prompt-modal');
    $('#prompt-title').textContent = 'Import Backup';
    const count = Object.keys(parsed.characters || {}).length;
    $('#prompt-body').innerHTML = `
      <p>Backup contains <strong>${count}</strong> character(s).</p>
      <button class="btn btn-primary full" id="imp-replace" style="margin-bottom:8px;">Replace all my data with backup</button>
      <button class="btn btn-ghost full" id="imp-merge">Merge — add these as new characters</button>
    `;
    $('#prompt-ok').textContent = 'Done';
    modal.hidden = false;
    const close = () => { modal.hidden = true; cleanup(); };
    const replace = () => {
      state = parsed;
      if (!state.settings) state.settings = { sound: true, haptic: true, autoHeal: true };
      saveState(); render(); close();
      toast('Backup restored.', 'success');
    };
    const merge = () => { mergeImport(parsed); close(); };
    const cleanup = () => {
      $('#imp-replace')?.removeEventListener('click', replace);
      $('#imp-merge')?.removeEventListener('click', merge);
      $('#prompt-cancel').removeEventListener('click', close);
      $('#prompt-cancel-2').removeEventListener('click', close);
      $('#prompt-ok').onclick = null;
    };
    $('#imp-replace').addEventListener('click', replace);
    $('#imp-merge').addEventListener('click', merge);
    $('#prompt-cancel').addEventListener('click', close);
    $('#prompt-cancel-2').addEventListener('click', close);
    $('#prompt-ok').onclick = close;
  }

  function mergeImport(parsed) {
    // Conservative merge: import any characters whose id isn't already present (regen ids to avoid collision)
    let added = 0;
    for (const c of Object.values(parsed.characters || {})) {
      c.id = uid();
      state.characters[c.id] = c;
      added += 1;
    }
    saveState(); render();
    if (added) toast(`Merged ${added} characters.`, 'success');
  }

  // ============================================================
  // FX
  // ============================================================
  function toast(message, kind = '') {
    const el = document.createElement('div');
    el.className = 'toast ' + kind;
    el.textContent = message;
    $('#toast-container').appendChild(el);
    setTimeout(() => el.remove(), 3000);
  }

  function haptic() {
    try {
      if (state.settings.haptic && navigator.vibrate) navigator.vibrate(20);
    } catch {}
  }

  function playLevelUpSound() {
    if (!state.settings.sound) return;
    try {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) return;
      const ctx = new Ctx();
      const o1 = ctx.createOscillator();
      const g = ctx.createGain();
      o1.type = 'triangle';
      o1.frequency.setValueAtTime(523, ctx.currentTime);    // C5
      o1.frequency.setValueAtTime(659, ctx.currentTime + 0.1); // E5
      o1.frequency.setValueAtTime(784, ctx.currentTime + 0.2); // G5
      o1.frequency.setValueAtTime(1047, ctx.currentTime + 0.3); // C6
      g.gain.setValueAtTime(0.0001, ctx.currentTime);
      g.gain.exponentialRampToValueAtTime(0.3, ctx.currentTime + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + 0.6);
      o1.connect(g).connect(ctx.destination);
      o1.start();
      o1.stop(ctx.currentTime + 0.7);
    } catch {}
  }

  function celebrateExp(c, result) {
    if (!result || !result.totalGained) return;
    toast(`+${result.totalGained.toLocaleString()} EXP`, 'exp');
    if (result.levels > 0) {
      haptic(); haptic();
      playLevelUpSound();
      const overlay = $('#levelup-overlay');
      $('#levelup-sub').textContent = `Lv ${result.startLevel} → Lv ${c.level}`;
      const detail = $('#levelup-detail');
      detail.innerHTML = result.details.map(d => `
        <div><span class="lvl">Lv ${d.from} → ${d.to}</span></div>
        <div class="gain">+${d.hpGain} HP · +${d.mpGain} MP</div>
        ${d.statChanges.length ? `<div class="gain">${d.statChanges.join(' · ')}</div>` : ''}
        <hr style="border-color:rgba(201, 169, 106, 0.15);margin:6px 0;">
      `).join('');
      overlay.hidden = false;
      // Stat bump animation
      setTimeout(() => {
        $$('#stat-list .stat-row').forEach(row => {
          row.classList.add('stat-bump');
          setTimeout(() => row.classList.remove('stat-bump'), 600);
        });
      }, 200);
    }
  }

  // Resize uploaded image down to a square data URL
  function resizeImageToDataURL(file, size = 256) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        const img = new Image();
        img.onload = () => {
          const canvas = document.createElement('canvas');
          canvas.width = size; canvas.height = size;
          const ctx = canvas.getContext('2d');
          // Cover-fit
          const r = Math.max(size / img.width, size / img.height);
          const w = img.width * r, h = img.height * r;
          ctx.drawImage(img, (size - w) / 2, (size - h) / 2, w, h);
          resolve(canvas.toDataURL('image/jpeg', 0.82));
        };
        img.onerror = reject;
        img.src = reader.result;
      };
      reader.onerror = reject;
      reader.readAsDataURL(file);
    });
  }

  // ============================================================
  // INIT
  // ============================================================
  function boot() {
    wireUp();
    render();
    // PWA service worker
    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.register('service-worker.js').catch(() => { /* ok offline */ });
    }
  }
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot, { once: true });
  } else {
    boot();
  }

  // Expose minimal API for debugging in console
  window.__sp = { get state() { return state; }, save: saveState, render };
})();
