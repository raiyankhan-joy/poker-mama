(() => {
  'use strict';

  const $ = (id) => document.getElementById(id);

  const lobbyScreen = $('lobby-screen');
  const gameScreen = $('game-screen');
  const t29Screen = $('t29-screen');

  const tabPoker = $('mode-tab-poker');
  const tab29 = $('mode-tab-29');
  const pokerLobbyGrid = $('poker-lobby-grid');
  const t29LobbyGrid = $('t29-lobby-grid');

  let currentT29State = null;
  let t29HostId = null;
  let t29MyId = null;
  let selectedTargetScore = 6;
  let selectedBidAmount = 16;

  // Performance & zero-flicker DOM caches
  let pendingT29State = null;
  let t29RafId = 0;
  let lastSeatSigs = ['', '', '', ''];
  let lastTrickSig = '';
  let renderedTrickKeys = new Set();
  let lastPendingWinnerSlot = '';
  let sweepCleanupTimer = null;
  let lastHandCodes = '';
  let lastHandSig = '';
  let lastPickerSig = '';
  let seenHandCodes = new Set();
  let lastRoundNumber = -1;
  let lastTrickCardCount = 0;
  let lastTrumpRevealed = false;
  let lastPhase = '';
  let playActionLock = false;
  let roundCountdownTimer = null;

  function resetT29Caches() {
    lastSeatSigs = ['', '', '', ''];
    lastTrickSig = '';
    renderedTrickKeys = new Set();
    lastPendingWinnerSlot = '';
    if (sweepCleanupTimer) {
      clearTimeout(sweepCleanupTimer);
      sweepCleanupTimer = null;
    }
    lastHandCodes = '';
    lastHandSig = '';
    lastPickerSig = '';
    seenHandCodes = new Set();
    lastRoundNumber = -1;
    lastTrickCardCount = 0;
    lastTrumpRevealed = false;
    lastPhase = '';
    playActionLock = false;
    bidActionLock = false;
    trumpActionLock = false;
    const tz = $('t29-trick-zone');
    if (tz) tz.innerHTML = '';
    if (roundCountdownTimer) {
      clearInterval(roundCountdownTimer);
      roundCountdownTimer = null;
    }
  }

  function playSfx(name) {
    try {
      if (window.pokerSound && typeof window.pokerSound.play === 'function') {
        window.pokerSound.play(name);
      }
    } catch (_) {}
  }

  function sendMsg(payload) {
    if (typeof window.__pokerSend === 'function') {
      window.__pokerSend(payload);
    }
  }

  function showMsgToast(text) {
    if (typeof window.__pokerToast === 'function') {
      window.__pokerToast(text);
    }
  }

  function escapeHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  // ================= LOBBY GAME MODE SWITCHER (POKER <-> 29) =================
  function setLobbyMode(mode) {
    const is29 = mode === '29';
    tabPoker?.classList.toggle('active', !is29);
    tab29?.classList.toggle('active', is29);
    pokerLobbyGrid?.classList.toggle('hidden', is29);
    t29LobbyGrid?.classList.toggle('hidden', !is29);
    try {
      localStorage.setItem('pooker_game_mode', is29 ? '29' : 'poker');
    } catch (_) {}
  }

  tabPoker?.addEventListener('click', () => setLobbyMode('poker'));
  tab29?.addEventListener('click', () => setLobbyMode('29'));

  try {
    const savedMode = localStorage.getItem('pooker_game_mode');
    if (savedMode === '29') setLobbyMode('29');
  } catch (_) {}

  // Target Score selector (6 / 9 / 12)
  document.querySelectorAll('#t29-target-selector .sel-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('#t29-target-selector .sel-btn').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      selectedTargetScore = Number(btn.dataset.target) || 6;
    });
  });

  function getPlayerProfile() {
    const name = ($('player-name-input')?.value || '').trim() || 'Player 1';
    const activeAv = document.querySelector('#avatar-picker .av-btn.active');
    const avatar = activeAv?.dataset?.avatar || '😎';
    return { name, avatar };
  }

  $('btn-t29-solo')?.addEventListener('click', () => {
    const { name, avatar } = getPlayerProfile();
    sendMsg({
      type: 't29_create_room',
      playerName: name,
      avatar,
      targetScore: selectedTargetScore,
      fillWithBots: true
    });
    window.__enterTableOrientation?.();
  });

  $('btn-t29-create')?.addEventListener('click', () => {
    const { name, avatar } = getPlayerProfile();
    sendMsg({
      type: 't29_create_room',
      playerName: name,
      avatar,
      targetScore: selectedTargetScore,
      fillWithBots: false
    });
    window.__enterTableOrientation?.();
  });

  $('btn-t29-join')?.addEventListener('click', () => {
    const input = $('t29-room-code-input');
    let code = (input?.value || '').trim().toUpperCase();
    const match = code.match(/[?&]ROOM=([A-Z0-9]{4,8})/i);
    if (match) code = match[1].toUpperCase();
    if (!code || code.length < 4) {
      showMsgToast('🔒 Enter a valid 29 Room Code to Join!');
      input?.focus();
      return;
    }
    const { name, avatar } = getPlayerProfile();
    sendMsg({ type: 'join_room', roomId: code, playerName: name, avatar });
    window.__enterTableOrientation?.();
  });

  // ================= 29 TABLE CONTROLS =================
  $('t29-room-badge')?.addEventListener('click', () => {
    if (!currentT29State) return;
    navigator.clipboard?.writeText(currentT29State.roomId).catch(() => {});
    showMsgToast(`📋 29 Room Code ${currentT29State.roomId} copied!`);
  });

  $('btn-t29-leave')?.addEventListener('click', () => {
    window.__exitTableOrientation?.();
    sendMsg({ type: 'leave_room' });
  });

  $('btn-t29-add-bot')?.addEventListener('click', () => sendMsg({ type: 'add_bot' }));
  $('btn-t29-remove-bot')?.addEventListener('click', () => sendMsg({ type: 'remove_bot' }));
  $('btn-t29-random-pairs')?.addEventListener('click', () => sendMsg({ type: 't29_random_pairs' }));
  $('btn-t29-start')?.addEventListener('click', () => sendMsg({ type: 'start_game' }));
  $('btn-t29-copy-code')?.addEventListener('click', () => {
    if (!currentT29State) return;
    const url = `${window.location.origin}${window.location.pathname}?room=${encodeURIComponent(currentT29State.roomId)}`;
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      navigator.clipboard.writeText(url).catch(() => {});
    }
    showMsgToast(`🔗 29 Invite Link copied! Room ${currentT29State.roomId}`);
  });
  $('btn-t29-next-round')?.addEventListener('click', () => sendMsg({ type: 't29_next_round' }));

  let bidActionLock = false;
  let trumpActionLock = false;
  let stepHoldTimer = null;
  let stepHoldInterval = null;
  let lastBidPresetsMin = -1;

  function stopStepHold() {
    if (stepHoldTimer) { clearTimeout(stepHoldTimer); stepHoldTimer = null; }
    if (stepHoldInterval) { clearInterval(stepHoldInterval); stepHoldInterval = null; }
  }

  function stepBid(delta) {
    const min = currentT29State?.validActions?.minBid || 16;
    const next = Math.min(28, Math.max(min, selectedBidAmount + delta));
    if (next !== selectedBidAmount) {
      selectedBidAmount = next;
      updateBidDisplay();
    }
  }

  function bindStepper(btn, delta) {
    if (!btn) return;
    btn.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      stepBid(delta);
      stopStepHold();
      stepHoldTimer = setTimeout(() => {
        stepHoldInterval = setInterval(() => stepBid(delta), 85);
      }, 280);
    });
    ['pointerup', 'pointerleave', 'pointercancel'].forEach((ev) => {
      btn.addEventListener(ev, stopStepHold);
    });
  }

  bindStepper($('btn-t29-bid-minus'), -1);
  bindStepper($('btn-t29-bid-plus'), 1);

  $('t29-bid-presets')?.addEventListener('click', (e) => {
    const pill = e.target.closest('.t29-preset-pill');
    if (!pill) return;
    const val = Number(pill.dataset.val);
    if (Number.isFinite(val)) {
      selectedBidAmount = val;
      updateBidDisplay();
    }
  });

  $('btn-t29-bid-confirm')?.addEventListener('click', () => {
    if (bidActionLock) return;
    bidActionLock = true;
    $('t29-bid-bar')?.classList.add('hidden');
    playSfx('chip');
    sendMsg({ type: 't29_bid', action: 'bid', amount: selectedBidAmount });
    setTimeout(() => { bidActionLock = false; }, 900);
  });

  $('btn-t29-pass')?.addEventListener('click', () => {
    if (bidActionLock) return;
    bidActionLock = true;
    $('t29-bid-bar')?.classList.add('hidden');
    playSfx('fold');
    sendMsg({ type: 't29_bid', action: 'pass' });
    setTimeout(() => { bidActionLock = false; }, 900);
  });

  document.querySelectorAll('#t29-trump-picker .t29-suit-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (trumpActionLock) return;
      const suit = btn.dataset.suit;
      if (suit) {
        trumpActionLock = true;
        btn.classList.add('selected');
        playSfx('card');
        sendMsg({ type: 't29_set_trump', suit });
        setTimeout(() => {
          $('t29-trump-picker')?.classList.add('hidden');
          btn.classList.remove('selected');
        }, 120);
        setTimeout(() => { trumpActionLock = false; }, 900);
      }
    });
  });

  $('btn-t29-reveal-trump')?.addEventListener('click', () => {
    $('btn-t29-reveal-trump')?.classList.add('hidden');
    playSfx('win');
    sendMsg({ type: 't29_reveal_trump' });
  });

  $('btn-t29-declare-pair')?.addEventListener('click', () => {
    $('btn-t29-declare-pair')?.classList.add('hidden');
    playSfx('win');
    sendMsg({ type: 't29_declare_pair' });
  });

  // Ultra-responsive tap handler on player's hand (0ms touch-up response, zero missed taps on mobile!)
  const myHandContainer = $('t29-my-hand');
  let handTapStart = null;

  function triggerPlayCardEl(cardEl) {
    if (playActionLock || !cardEl) return;
    const code = cardEl.dataset.code;
    if (!code) return;
    playActionLock = true;

    // 1) Optimistically throw card straight onto the center felt at 0ms (zero server wait!)
    const me = currentT29State?.players?.find((p) => p.id === t29MyId);
    const cardObj = me?.hand?.find((c) => c.code === code);
    const trickZone = $('t29-trick-zone');
    if (cardObj && trickZone && t29MyId) {
      const hint = trickZone.querySelector('.t29-trick-hint');
      if (hint) hint.remove();
      trickZone.querySelectorAll('.t29-trick-slot.sweeping').forEach((el) => el.remove());
      const key = `${t29MyId}:${code}`;
      if (!trickZone.querySelector(`.t29-trick-slot[data-tkey="${CSS.escape(key)}"]`)) {
        const wrap = document.createElement('div');
        wrap.className = 't29-trick-slot trick-bottom';
        wrap.dataset.tkey = key;
        wrap.innerHTML = renderCardFace(cardObj, 't29-trick-card');
        trickZone.appendChild(wrap);
        renderedTrickKeys.add(key);
      }
    }

    // 2) Smoothly lift & collapse played card out of hand immediately
    cardEl.classList.remove('t29-playable');
    cardEl.classList.add('t29-flying-out');
    playSfx('card');
    sendMsg({ type: 't29_play_card', cardCode: code });
    setTimeout(() => { playActionLock = false; }, 900);
  }

  myHandContainer?.addEventListener('pointerdown', (e) => {
    const cardEl = e.target.closest('.t29-card.t29-playable');
    if (!cardEl) { handTapStart = null; return; }
    handTapStart = { x: e.clientX, y: e.clientY, el: cardEl };
  }, { passive: true });

  myHandContainer?.addEventListener('pointerup', (e) => {
    if (!handTapStart) return;
    const dx = Math.abs(e.clientX - handTapStart.x);
    const dy = Math.abs(e.clientY - handTapStart.y);
    const targetEl = handTapStart.el;
    handTapStart = null;
    if (dx < 16 && dy < 24 && targetEl.classList.contains('t29-playable')) {
      triggerPlayCardEl(targetEl);
    }
  }, { passive: true });

  myHandContainer?.addEventListener('pointercancel', () => { handTapStart = null; }, { passive: true });

  myHandContainer?.addEventListener('click', (e) => {
    const cardEl = e.target.closest('.t29-card.t29-playable');
    if (cardEl) triggerPlayCardEl(cardEl);
  });

  function updateBidDisplay() {
    const min = currentT29State?.validActions?.minBid || 16;
    const el = $('t29-bid-val');
    if (el) el.textContent = String(selectedBidAmount);
    const btnNum = $('t29-bid-btn-num');
    if (btnNum) btnNum.textContent = String(selectedBidAmount);
    const minusBtn = $('btn-t29-bid-minus');
    const plusBtn = $('btn-t29-bid-plus');
    if (minusBtn) minusBtn.disabled = selectedBidAmount <= min;
    if (plusBtn) plusBtn.disabled = selectedBidAmount >= 28;
    document.querySelectorAll('#t29-bid-presets .t29-preset-pill').forEach((p) => {
      p.classList.toggle('active', Number(p.dataset.val) === selectedBidAmount);
    });
  }

  function renderBidPresets(minBid) {
    const wrap = $('t29-bid-presets');
    if (!wrap || lastBidPresetsMin === minBid) return;
    lastBidPresetsMin = minBid;
    const vals = [];
    for (const step of [0, 1, 2, 4]) {
      const v = minBid + step;
      if (v <= 28 && !vals.includes(v)) vals.push(v);
    }
    wrap.innerHTML = vals
      .map((v) => `<button type="button" class="t29-preset-pill" data-val="${v}">${v}</button>`)
      .join('');
  }

  function getInitials(name) {
    const parts = String(name || 'P').trim().split(/\s+/).filter(Boolean);
    if (parts.length >= 2) return (parts[0][0] + parts[1][0]).toUpperCase();
    return String(name || 'P').slice(0, 2).toUpperCase();
  }

  // Crisp high-DPI vector SVG suit pips (eliminates blurry/mismatched OS emoji hearts & spades!)
  const SUIT_SVGS = {
    S: '<svg viewBox="0 0 24 24" class="t29-svg-suit" aria-hidden="true"><path fill="currentColor" d="M12 2C9.2 6.2 3.5 9.8 3.5 14.3c0 2.7 2.1 4.7 4.7 4.7 1.4 0 2.5-.6 3.1-1.5-.1 1.6-.7 3.1-2.2 4.5h5.8c-1.5-1.4-2.1-2.9-2.2-4.5.6.9 1.7 1.5 3.1 1.5 2.6 0 4.7-2 4.7-4.7C20.5 9.8 14.8 6.2 12 2z"/></svg>',
    H: '<svg viewBox="0 0 24 24" class="t29-svg-suit" aria-hidden="true"><path fill="currentColor" d="M12 21.35l-1.45-1.32C5.4 15.36 2 12.28 2 8.5 2 5.42 4.42 3 7.5 3c1.9 0 3.63.98 4.5 2.48C12.87 3.98 14.6 3 16.5 3 19.58 3 22 5.42 22 8.5c0 3.78-3.4 6.86-8.55 11.54L12 21.35z"/></svg>',
    D: '<svg viewBox="0 0 24 24" class="t29-svg-suit" aria-hidden="true"><path fill="currentColor" d="M12 2L20.5 12 12 22 3.5 12 12 2z"/></svg>',
    C: '<svg viewBox="0 0 24 24" class="t29-svg-suit" aria-hidden="true"><path fill="currentColor" d="M12 2.5a4.2 4.2 0 0 0-4.2 4.2c0 1.4.7 2.6 1.7 3.4a4.3 4.3 0 0 0-6 3.9 4.3 4.3 0 0 0 4.3 4.3c1.5 0 2.8-.7 3.5-1.8-.1 1.7-.7 3.3-2.2 4.5h5.8c-1.5-1.2-2.1-2.8-2.2-4.5.7 1.1 2 1.8 3.5 1.8a4.3 4.3 0 0 0 4.3-4.3 4.3 4.3 0 0 0-6-3.9c1-.8 1.7-2 1.7-3.4A4.2 4.2 0 0 0 12 2.5z"/></svg>'
  };

  function getSuitSvg(suit) {
    return SUIT_SVGS[suit] || '';
  }

  function renderCardFace(card, extraClass = '', styleAttr = '') {
    const isRed = card.suit === 'H' || card.suit === 'D';
    const isCourt = card.label === 'J' || card.label === 'Q' || card.label === 'K' || card.label === 'A' || card.label === '9';
    const ptTier = card.points >= 3 ? 'pt-3' : card.points === 2 ? 'pt-2' : 'pt-1';
    const ptBadge = card.points > 0
      ? `<span class="t29-pt-badge ${ptTier}">+${card.points}</span>`
      : '';
    const suitSvg = getSuitSvg(card.suit);
    const styleStr = styleAttr ? ` style="${styleAttr}"` : '';
    return `
      <div class="t29-card ${isRed ? 'red' : 'black'} ${isCourt ? 't29-court' : ''} ${extraClass}" data-code="${escapeHtml(card.code)}" data-suit="${escapeHtml(card.suit)}"${styleStr}>
        <div class="t29-corner">
          <span class="t29-rank">${escapeHtml(card.label)}</span>
          <span class="t29-suit">${suitSvg}</span>
        </div>
        <div class="t29-center">
          <span class="t29-pip">${suitSvg}</span>
        </div>
        ${ptBadge}
      </div>
    `;
  }

  function renderT29State(state) {
    currentT29State = state;
    lobbyScreen?.classList.add('hidden');
    gameScreen?.classList.add('hidden');
    t29Screen?.classList.remove('hidden');

    // Top bar
    const codeEl = $('t29-display-code');
    if (codeEl) codeEl.textContent = state.roomId;
    const roundEl = $('t29-display-round');
    if (roundEl) roundEl.textContent = `${state.roundNumber || 0}`;
    const trickEl = $('t29-display-trick');
    if (trickEl) trickEl.textContent = state.phase === 'PLAYING' ? `${state.trickNumber}/8` : state.phase;

    const scoreEl = $('t29-team-score');
    if (scoreEl) {
      scoreEl.innerHTML = `Team A <strong class="pos">${state.teamScores.A}</strong> &bull; Team B <strong class="neg">${state.teamScores.B}</strong> <span class="t29-target">/${state.targetScore}</span>`;
    }

    const ptsEl = $('t29-round-pts');
    if (ptsEl) {
      ptsEl.textContent = `Pts A:${state.roundPoints.A} • B:${state.roundPoints.B}`;
    }

    const bidEl = $('t29-bid-pill');
    if (bidEl) {
      bidEl.textContent = state.highestBid > 0
        ? `Bid: ${state.highestBid} (${state.highestBidderName || ''})`
        : 'Bid: —';
    }

    const trumpEl = $('t29-trump-pill');
    if (trumpEl) {
      if (state.trumpSuit) {
        const isRed = state.trumpSuit === 'H' || state.trumpSuit === 'D';
        const lockTag = state.trumpRevealed ? '' : ' 🔒';
        trumpEl.innerHTML = `Trump: <strong style="color:${isRed ? '#f87171' : '#fde68a'}">${escapeHtml(state.trumpSymbol)} ${escapeHtml(state.trumpName)}</strong>${lockTag}`;
      } else {
        trumpEl.textContent = state.phase === 'PLAYING' ? 'Trump: 🔒 Hidden' : 'Trump: —';
      }
    }

    // Center Felt HUD Medallion
    const hudBid = $('t29-hud-bid');
    if (hudBid) hudBid.textContent = state.highestBid > 0 ? `${state.highestBid}` : '—';
    const hudTrump = $('t29-hud-trump');
    if (hudTrump) {
      if (state.trumpSuit) {
        const isRed = state.trumpSuit === 'H' || state.trumpSuit === 'D';
        hudTrump.innerHTML = `<span class="t29-hud-suit" style="color:${isRed ? '#f87171' : '#fde68a'}">${getSuitSvg(state.trumpSuit)}</span>${state.trumpRevealed ? '' : ' 🔒'}`;
      } else {
        hudTrump.textContent = state.phase === 'PLAYING' ? '🔒' : '—';
      }
    }
    const hudPts = $('t29-hud-pts');
    if (hudPts) hudPts.textContent = `A ${state.roundPoints.A} : ${state.roundPoints.B} B`;

    // Rotate 4 players so viewer is always at Bottom (index 0: Bottom, 1: Left, 2: Top/Partner, 3: Right)
    const myIdx = state.players.findIndex((p) => p.id === t29MyId);
    const ordered = [];
    for (let offset = 0; offset < 4; offset++) {
      const idx = myIdx >= 0 ? (myIdx + offset) % 4 : offset;
      ordered.push(state.players[idx] || null);
    }

    const slotIds = ['t29-seat-bottom', 't29-seat-left', 't29-seat-top', 't29-seat-right'];
    const posLabels = ['You', 'Opponent', 'Partner', 'Opponent'];

    // Detect new round transition so cards deal fresh and old trick/hand caches clear cleanly
    const curRound = Number(state.roundNumber || 0);
    if (curRound !== lastRoundNumber) {
      lastRoundNumber = curRound;
      seenHandCodes = new Set();
      renderedTrickKeys = new Set();
      lastTrickSig = '';
      lastHandCodes = '';
      lastHandSig = '';
    }
    if (state.phase === 'LOBBY' || state.phase === 'ROUND_END' || state.phase === 'MATCH_OVER') {
      seenHandCodes = new Set();
    }

    // Subtle sound cues on state transitions
    const curTrickLen = state.currentTrick ? state.currentTrick.length : 0;
    if (curTrickLen > lastTrickCardCount) playSfx('card');
    if (state.trumpRevealed && !lastTrumpRevealed) playSfx('win');
    if (state.phase === 'ROUND_END' && lastPhase !== 'ROUND_END') playSfx('win');
    lastTrickCardCount = curTrickLen;
    lastTrumpRevealed = Boolean(state.trumpRevealed);
    lastPhase = state.phase;
    playActionLock = false;
    bidActionLock = false;
    trumpActionLock = false;

    ordered.forEach((p, slotIdx) => {
      const el = $(slotIds[slotIdx]);
      if (!el) return;
      const seatSig = p
        ? `${p.id}|${p.name}|${p.team}|${p.cardCount}|${p.isCurrentTurn ? 1 : 0}|${p.isBidder ? 1 : 0}|${p.lastAction || ''}`
        : `empty_${slotIdx}`;
      if (lastSeatSigs[slotIdx] === seatSig) return;
      lastSeatSigs[slotIdx] = seatSig;

      if (!p) {
        el.innerHTML = `<div class="t29-seat-card empty">Waiting Seat ${slotIdx + 1}...</div>`;
        return;
      }
      const isMe = p.id === t29MyId;
      const roleTag = isMe ? 'You' : slotIdx === 2 ? 'Partner' : posLabels[slotIdx];
      const initials = getInitials(p.name);
      // Clean Poker-style navy-and-gold card backs for other players (zero rotation blur!)
      const backCount = !isMe ? Math.min(4, p.cardCount || 0) : 0;
      let backsHtml = '';
      if (backCount > 0) {
        const items = [];
        for (let b = 0; b < backCount; b++) {
          items.push('<div class="t29-mini-back"></div>');
        }
        backsHtml = `<div class="t29-fan-backs">${items.join('')}</div>`;
      }
      el.innerHTML = `
        ${backsHtml}
        <div class="t29-seat-card ${p.isCurrentTurn ? 'active-turn' : ''} ${p.team === 'A' ? 'team-a' : 'team-b'}">
          <div class="t29-avatar ${p.team === 'A' ? 'a' : 'b'}">${escapeHtml(initials)}</div>
          <div class="t29-seat-body">
            <div class="t29-seat-top">
              <span class="t29-seat-name">${escapeHtml(p.name)}</span>
              ${p.isBidder ? '<span class="t29-caller-chip">★ Caller</span>' : `<span class="t29-team-badge ${p.team === 'A' ? 'a' : 'b'}">${p.team}</span>`}
            </div>
            <div class="t29-seat-meta">
              <span>${roleTag}</span>
              <span>${p.cardCount} cards</span>
            </div>
          </div>
          ${p.lastAction ? `<div class="t29-seat-act">${escapeHtml(p.lastAction)}</div>` : ''}
        </div>
      `;
    });

    // Center 4-card trick area (0ms optimistic throw + real-life sweep-to-winner animation!)
    const trickZone = $('t29-trick-zone');
    if (trickZone) {
      const displayCards = state.phase === 'PLAYING' ? (state.currentTrick || []) : [];
      const slotNames = ['bottom', 'left', 'top', 'right'];
      const slotClasses = ['trick-bottom', 'trick-left', 'trick-top', 'trick-right'];

      if (state.trickPausePending && state.trickWinnerId) {
        const winIdx = ordered.findIndex((p) => p && p.id === state.trickWinnerId);
        lastPendingWinnerSlot = slotNames[winIdx >= 0 ? winIdx : 0];
      }

      const trickSig = `${state.phase}|${state.trickNumber}|${state.trickPausePending ? state.trickWinnerId : ''}|${displayCards.map((e) => `${e.playerId}:${e.card.code}`).join(',')}`;
      if (trickSig !== lastTrickSig) {
        lastTrickSig = trickSig;
        if (displayCards.length === 0) {
          const existingSlots = Array.from(trickZone.querySelectorAll('.t29-trick-slot:not(.sweeping)'));
          renderedTrickKeys.clear();
          if (existingSlots.length > 0 && lastPendingWinnerSlot && state.phase === 'PLAYING') {
            // Smoothly sweep all 4 cards toward the trick winner's seat like real life!
            const sweepDir = lastPendingWinnerSlot;
            lastPendingWinnerSlot = '';
            existingSlots.forEach((slot) => {
              slot.classList.add('sweeping', `sweep-${sweepDir}`);
            });
            if (sweepCleanupTimer) clearTimeout(sweepCleanupTimer);
            sweepCleanupTimer = setTimeout(() => {
              sweepCleanupTimer = null;
              trickZone.querySelectorAll('.t29-trick-slot.sweeping').forEach((el) => el.remove());
              if (
                trickZone.children.length === 0 &&
                currentT29State?.phase === 'PLAYING' &&
                currentT29State?.validActions?.isMyTurn &&
                (currentT29State?.currentTrick?.length || 0) === 0
              ) {
                trickZone.innerHTML = '<div class="t29-trick-hint">Your lead — tap a card</div>';
              }
            }, 250);
          } else {
            lastPendingWinnerSlot = '';
            if (state.phase === 'PLAYING' && state.validActions?.isMyTurn) {
              trickZone.innerHTML = '<div class="t29-trick-hint">Your lead — tap a card</div>';
            } else {
              trickZone.innerHTML = '';
            }
          }
        } else {
          // Remove hint and any finished sweeping cards
          const hint = trickZone.querySelector('.t29-trick-hint');
          if (hint) hint.remove();
          trickZone.querySelectorAll('.t29-trick-slot.sweeping').forEach((el) => el.remove());

          const activeKeys = new Set();

          for (const entry of displayCards) {
            const key = `${entry.playerId}:${entry.card.code}`;
            activeKeys.add(key);
            const isWinner = Boolean(state.trickPausePending && state.trickWinnerId === entry.playerId);
            let slotEl = trickZone.querySelector(`.t29-trick-slot[data-tkey="${CSS.escape(key)}"]`);
            if (!slotEl) {
              const relSlot = ordered.findIndex((p) => p && p.id === entry.playerId);
              const cls = slotClasses[relSlot >= 0 ? relSlot : 0];
              const wrap = document.createElement('div');
              wrap.className = `t29-trick-slot ${cls}`;
              wrap.dataset.tkey = key;
              wrap.innerHTML = renderCardFace(entry.card, 't29-trick-card' + (isWinner ? ' winning-card' : ''));
              trickZone.appendChild(wrap);
              renderedTrickKeys.add(key);
            } else {
              const cardEl = slotEl.querySelector('.t29-card');
              if (cardEl) cardEl.classList.toggle('winning-card', isWinner);
            }
          }

          // Clean up any stale cards from previous trick
          trickZone.querySelectorAll('.t29-trick-slot').forEach((el) => {
            if (!activeKeys.has(el.dataset.tkey)) {
              el.remove();
            }
          });
          renderedTrickKeys = activeKeys;
        }
      }
    }

    const lastTrickBar = $('t29-last-trick-bar');
    if (lastTrickBar) {
      if (state.lastTrick) {
        lastTrickBar.textContent = `Last Trick #${state.lastTrick.trickNumber}: ${state.lastTrick.winnerName} (Team ${state.lastTrick.winnerTeam}) +${state.lastTrick.points} pts`;
        lastTrickBar.classList.remove('hidden');
      } else {
        lastTrickBar.classList.add('hidden');
      }
    }

    // Waiting Overlay + Live Host Team Pair Picker
    const waitOverlay = $('t29-waiting-overlay');
    if (state.phase === 'LOBBY') {
      waitOverlay?.classList.remove('hidden');
      const wc = $('t29-wait-code');
      if (wc) wc.textContent = state.roomId;
      const wp = $('t29-wait-count');
      if (wp) wp.textContent = `${state.players.length}/4`;
      const isHost = t29MyId === t29HostId;
      $('t29-host-controls')?.classList.toggle('hidden', !isHost);
      $('t29-nonhost-msg')?.classList.toggle('hidden', isHost);

      const pickerEl = $('t29-team-picker');
      if (pickerEl) {
        const pickerSig = `${isHost ? 1 : 0}|${state.players.map((p) => `${p.id}:${p.name}:${p.team}:${p.isBot ? 1 : 0}`).join(',')}`;
        if (pickerSig !== lastPickerSig) {
          lastPickerSig = pickerSig;
          const teamA = state.players.filter((p) => p.team === 'A');
          const teamB = state.players.filter((p) => p.team === 'B');
          const renderTeamCol = (label, cls, members) => {
            const rows = [0, 1].map((slot) => {
              const p = members[slot];
              if (!p) return '<div class="t29-pair-row empty">Waiting for player...</div>';
              const swapBtn = isHost && state.players.length >= 2
                ? `<button type="button" class="t29-swap-btn" data-pid="${escapeHtml(p.id)}" title="Swap to opposite team">⇄ Swap</button>`
                : '';
              return `
                <div class="t29-pair-row">
                  <span class="t29-pair-name">${escapeHtml(p.name)}${p.id === t29MyId ? ' (You)' : ''}${p.isBot ? ' [AI]' : ''}</span>
                  ${swapBtn}
                </div>
              `;
            }).join('');
            return `<div class="t29-pair-col ${cls}"><div class="t29-pair-title">${label}</div>${rows}</div>`;
          };
          pickerEl.innerHTML = renderTeamCol('Team A (Partners)', 'col-a', teamA) + renderTeamCol('Team B (Partners)', 'col-b', teamB);
          if (isHost) {
            pickerEl.querySelectorAll('.t29-swap-btn').forEach((btn) => {
              btn.addEventListener('click', () => {
                const pid = btn.dataset.pid;
                if (pid) sendMsg({ type: 't29_switch_team', targetPlayerId: pid });
              });
            });
          }
        }
      }
    } else {
      waitOverlay?.classList.add('hidden');
    }

    // Round End / Match Over Overlay
    const roundOverlay = $('t29-round-overlay');
    if (state.phase === 'ROUND_END' || state.phase === 'MATCH_OVER') {
      roundOverlay?.classList.remove('hidden');
      const s = state.lastRoundSummary;
      const titleEl = $('t29-round-title');
      const detailEl = $('t29-round-detail');
      const nextBtn = $('btn-t29-next-round');
      if (state.phase === 'MATCH_OVER') {
        if (titleEl) titleEl.textContent = `🏆 Team ${state.matchWinnerTeam} Wins the 29 Match!`;
        if (nextBtn) nextBtn.textContent = '🔄 Play New 29 Match';
      } else if (s) {
        if (titleEl) {
          titleEl.textContent = s.bidSucceeded
            ? `🏆 Team ${s.bidTeam} Made Bid (${s.pointsA} vs ${s.pointsB})`
            : `💥 Team ${s.bidTeam} Failed Bid (${s.pointsA} vs ${s.pointsB})`;
        }
        if (nextBtn) nextBtn.textContent = 'Next Round →';
      }
      if (detailEl && s) {
        detailEl.innerHTML = `
          <div>Caller: <strong>${escapeHtml(s.bidderName)}</strong> (Team ${s.bidTeam}) • Target: <strong>${s.bidAmount}</strong> • Trump: <strong>${escapeHtml(s.trumpSymbol)}</strong></div>
          <div style="margin-top:4px;">Match Score — Team A: <strong>${s.teamScores.A}</strong> | Team B: <strong>${s.teamScores.B}</strong></div>
        `;
      }
    } else {
      roundOverlay?.classList.add('hidden');
    }

    // Bottom Dock: Status + Controls + Player Hand
    const v = state.validActions || {};
    const statusEl = $('t29-turn-status');
    const activePlayer = state.players.find((p) => p.isCurrentTurn);
    if (statusEl) {
      if (state.phase === 'LOBBY') {
        statusEl.textContent = 'Waiting for 4 players...';
      } else if (state.phase === 'BIDDING') {
        statusEl.textContent = v.isMyTurn
          ? `✨ YOUR TURN: Bid (${v.minBid}–28) or Pass`
          : `Waiting for ${activePlayer?.name || 'player'} to bid...`;
      } else if (state.phase === 'CHOOSE_TRUMP') {
        statusEl.textContent = v.isMyTurn
          ? '✨ YOU WON THE BID! Pick your secret Trump suit'
          : `${activePlayer?.name || 'Bidder'} is choosing secret Trump...`;
      } else if (state.phase === 'PLAYING') {
        statusEl.textContent = v.isMyTurn
          ? (state.leadSuit ? `✨ YOUR TURN: Play a card (Follow suit or Reveal Trump)` : '✨ YOUR TURN: Lead any card')
          : `Waiting for ${activePlayer?.name || 'player'} to play...`;
      } else if (state.phase === 'ROUND_END') {
        statusEl.textContent = 'Round complete! Next round starting soon...';
      } else if (state.phase === 'MATCH_OVER') {
        statusEl.textContent = `Match complete! Team ${state.matchWinnerTeam} won.`;
      }
    }

    // Bidding bar (with live presets & −/+ stepper state)
    const bidBar = $('t29-bid-bar');
    if (bidBar) {
      const showBid = Boolean(v.canBid || v.canPass);
      bidBar.classList.toggle('hidden', !showBid);
      if (showBid && v.canBid) {
        const minBid = v.minBid || 16;
        if (selectedBidAmount < minBid || selectedBidAmount > 28) {
          selectedBidAmount = minBid;
        }
        renderBidPresets(minBid);
        updateBidDisplay();
      }
    }

    // Trump picker (shows live card counts per suit in your 4-card hand, just like real-life 29!)
    const trumpPicker = $('t29-trump-picker');
    if (trumpPicker) {
      trumpPicker.classList.toggle('hidden', !v.canChooseTrump);
      if (v.canChooseTrump) {
        const myObj = state.players.find((p) => p.id === t29MyId);
        const counts = { S: 0, H: 0, D: 0, C: 0 };
        if (myObj && Array.isArray(myObj.hand)) {
          myObj.hand.forEach((c) => {
            if (counts[c.suit] !== undefined) counts[c.suit] += 1;
          });
        }
        trumpPicker.querySelectorAll('[data-suit-count]').forEach((el) => {
          const s = el.dataset.suitCount;
          const n = counts[s] || 0;
          el.textContent = n > 0 ? `${n} held` : '0';
          el.closest('.t29-suit-btn')?.classList.toggle('has-cards', n > 0);
        });
      }
    }

    // Reveal Trump & Royal Pair buttons
    $('btn-t29-reveal-trump')?.classList.toggle('hidden', !v.canRevealTrump);
    $('btn-t29-declare-pair')?.classList.toggle('hidden', !v.canDeclarePair);

    // Render viewer's hand (Poker-grade in-place DOM updates: ZERO rebuild when turn changes!)
    const myHandEl = $('t29-my-hand');
    const me = state.players.find((p) => p.id === t29MyId);
    if (myHandEl) {
      const legalArr = v.legalCards || [];
      const canPlayNow = state.phase === 'PLAYING' && v.isMyTurn;
      const knownTrumpSuit = state.trumpSuit || '';
      const handList = me && Array.isArray(me.hand) ? me.hand : [];
      const handCodes = handList.map((c) => c.code).join(',');
      const handSig = `${curRound}|${handCodes}|${knownTrumpSuit}|${canPlayNow ? legalArr.join(',') : 'wait'}`;
      if (handSig !== lastHandSig) {
        lastHandSig = handSig;
        const legalSet = new Set(legalArr);
        if (handList.length === 0) {
          lastHandCodes = '';
          myHandEl.dataset.count = '0';
          myHandEl.innerHTML = '';
        } else if (handCodes === lastHandCodes && myHandEl.children.length === handList.length) {
          // Same cards in hand: ONLY update classes in-place — 0 DOM rebuild, 0 flicker!
          for (let i = 0; i < myHandEl.children.length; i++) {
            const cardEl = myHandEl.children[i];
            const code = cardEl.dataset.code;
            const suit = cardEl.dataset.suit;
            const isLegal = canPlayNow && legalSet.has(code);
            cardEl.classList.remove('t29-flying-out', 't29-deal-in');
            cardEl.classList.toggle('t29-playable', isLegal);
            cardEl.classList.toggle('t29-dim', canPlayNow && !isLegal);
            cardEl.classList.toggle('t29-trump-card', Boolean(knownTrumpSuit && suit === knownTrumpSuit));
          }
        } else {
          lastHandCodes = handCodes;
          myHandEl.dataset.count = String(handList.length);
          let newCardSeq = 0;
          myHandEl.innerHTML = handList
            .map((c) => {
              const isLegal = canPlayNow && legalSet.has(c.code);
              const isTrump = Boolean(knownTrumpSuit && c.suit === knownTrumpSuit);
              const isNew = !seenHandCodes.has(c.code);
              const classes = [];
              if (canPlayNow) classes.push(isLegal ? 't29-playable' : 't29-dim');
              if (isTrump) classes.push('t29-trump-card');
              if (isNew) classes.push('t29-deal-in');
              const dealDelay = isNew ? `--deal-delay:${(newCardSeq++ * 28)}ms` : '';
              return renderCardFace(c, classes.join(' '), dealDelay);
            })
            .join('');
          handList.forEach((c) => seenHandCodes.add(c.code));
        }
      }
    }

    // Only run Round-End countdown interval when needed (0% idle CPU)
    if (state.phase === 'ROUND_END' && state.roundEndRevealEndsAt) {
      if (!roundCountdownTimer) {
        roundCountdownTimer = setInterval(() => {
          if (!currentT29State || currentT29State.phase !== 'ROUND_END' || !currentT29State.roundEndRevealEndsAt) {
            clearInterval(roundCountdownTimer);
            roundCountdownTimer = null;
            return;
          }
          const rem = Math.max(0, currentT29State.roundEndRevealEndsAt - Date.now());
          const secs = Math.ceil(rem / 1000);
          const btn = $('btn-t29-next-round');
          if (btn) btn.textContent = secs > 0 ? `Next Round (${secs}s) →` : 'Starting Next Round...';
        }, 250);
      }
    } else if (roundCountdownTimer) {
      clearInterval(roundCountdownTimer);
      roundCountdownTimer = null;
    }
  }

  function scheduleRenderT29(state) {
    pendingT29State = state;
    if (t29RafId) return;
    t29RafId = window.requestAnimationFrame(() => {
      t29RafId = 0;
      if (pendingT29State) {
        const s = pendingT29State;
        pendingT29State = null;
        renderT29State(s);
      }
    });
  }

  window.t29UI = {
    handleGameState(msg) {
      t29HostId = msg.hostId;
      t29MyId = msg.myId;
      scheduleRenderT29(msg.state);
    },
    hide() {
      currentT29State = null;
      pendingT29State = null;
      if (t29RafId) {
        window.cancelAnimationFrame(t29RafId);
        t29RafId = 0;
      }
      resetT29Caches();
      t29Screen?.classList.add('hidden');
    },
    isActive() {
      return Boolean(t29Screen && !t29Screen.classList.contains('hidden'));
    }
  };
})();
