const crypto = require('crypto');

const T29_PHASES = {
  LOBBY: 'LOBBY',
  BIDDING: 'BIDDING',
  CHOOSE_TRUMP: 'CHOOSE_TRUMP',
  PLAYING: 'PLAYING',
  ROUND_END: 'ROUND_END',
  MATCH_OVER: 'MATCH_OVER'
};

const T29_SUITS = [
  { code: 'S', symbol: '♠', name: 'Spades' },
  { code: 'H', symbol: '♥', name: 'Hearts' },
  { code: 'D', symbol: '♦', name: 'Diamonds' },
  { code: 'C', symbol: '♣', name: 'Clubs' }
];

// Authentic 29 card hierarchy & points (Total card points = 28 + 1 last trick = 29)
const T29_RANKS = [
  { label: '7', power: 1, points: 0 },
  { label: '8', power: 2, points: 0 },
  { label: 'Q', power: 3, points: 0 },
  { label: 'K', power: 4, points: 0 },
  { label: '10', power: 5, points: 1 },
  { label: 'A', power: 6, points: 1 },
  { label: '9', power: 7, points: 2 },
  { label: 'J', power: 8, points: 3 }
];

const T29_BOT_NAMES = ['Karim 29', 'Nabila Ace', 'Tariq Trump', 'Rina Boss'];
const T29_BOT_AVATARS = ['🦊', '🦁', '🦅', '👑'];

/**
 * Cryptographically Secure 32-Card Deck for 29 Card Game (mirrors Poker's CryptoDeck).
 * Uses Node.js OS CSPRNG (crypto.randomInt / crypto.randomBytes):
 *  - Pass 1: Unbiased CSPRNG Fisher-Yates shuffle
 *  - Pass 2: Gilbert-Shannon-Reeds physical casino riffle + cryptographic random cut
 *  - Pass 3: Final CSPRNG Fisher-Yates shuffle across all 32! permutations
 *  - SHA-256 Commitment Hash + 256-bit Secret Salt (Provably Fair, zero predictability)
 */
class Crypto29Deck {
  constructor() {
    this.cards = [];
    this.shuffleId = null;
    this.commitmentHash = null;
    this._salt = null;
    this._initialOrder = [];
    this.resetAndShuffle();
  }

  resetAndShuffle() {
    this.cards = [];
    for (const s of T29_SUITS) {
      for (const r of T29_RANKS) {
        this.cards.push({
          code: `${r.label}${s.code}`,
          suit: s.code,
          symbol: s.symbol,
          label: r.label,
          power: r.power,
          points: r.points
        });
      }
    }

    // Pass 1: CSPRNG Fisher-Yates
    this._fisherYatesCSPRNG(this.cards);
    // Pass 2: Casino riffle + cryptographic random cut
    this._casinoRiffleAndCut(this.cards);
    // Pass 3: Final CSPRNG Fisher-Yates for strict mathematical uniformity
    this._fisherYatesCSPRNG(this.cards);

    // Integrity assertion: strictly 32 unique cards
    this._initialOrder = this.cards.map((c) => c.code);
    if (new Set(this._initialOrder).size !== 32) {
      throw new Error('29 Deck integrity failure: duplicate card detected');
    }

    this._salt = crypto.randomBytes(32).toString('hex');
    this.shuffleId = crypto.randomBytes(6).toString('hex').toUpperCase();
    this.commitmentHash = crypto
      .createHash('sha256')
      .update(`${this._initialOrder.join(',')}|${this._salt}`)
      .digest('hex');
  }

  _fisherYatesCSPRNG(arr) {
    for (let i = arr.length - 1; i > 0; i--) {
      const j = crypto.randomInt(0, i + 1);
      const tmp = arr[i];
      arr[i] = arr[j];
      arr[j] = tmp;
    }
  }

  _casinoRiffleAndCut(arr) {
    const mid = Math.floor(arr.length / 2) + crypto.randomInt(-3, 4);
    const left = arr.slice(0, mid);
    const right = arr.slice(mid);
    const merged = [];
    let l = 0;
    let r = 0;
    while (l < left.length || r < right.length) {
      if (l >= left.length) {
        merged.push(right[r++]);
      } else if (r >= right.length) {
        merged.push(left[l++]);
      } else {
        const total = (left.length - l) + (right.length - r);
        const pick = crypto.randomInt(0, total);
        if (pick < left.length - l) merged.push(left[l++]);
        else merged.push(right[r++]);
      }
    }
    const cutPoint = crypto.randomInt(6, arr.length - 6);
    const cutDeck = merged.slice(cutPoint).concat(merged.slice(0, cutPoint));
    for (let i = 0; i < arr.length; i++) {
      arr[i] = cutDeck[i];
    }
  }

  dealOne() {
    if (this.cards.length === 0) throw new Error('29 Deck is empty');
    return this.cards.pop();
  }

  getProof() {
    return {
      shuffleId: this.shuffleId,
      commitmentHash: this.commitmentHash,
      salt: this._salt,
      deckOrder: [...this._initialOrder]
    };
  }
}

class TwentyNineGame {
  constructor(roomId, options = {}) {
    this.roomId = roomId;
    this.gameType = '29';
    this.isPublic = options.isPublic !== false;
    this.maxPlayers = 4;
    this.targetScore = Number(options.targetScore) || 6;

    this.players = [];
    this.phase = T29_PHASES.LOBBY;
    this.roundNumber = 0;
    this.dealerIndex = -1;
    this.currentTurnIndex = -1;

    // Team A = seats 0 & 2, Team B = seats 1 & 3
    this.teamScores = { A: 0, B: 0 };

    // Per-round state
    this.deck = null;
    this.shuffleMeta = null;
    this.shuffleProof = null;
    this.highestBid = 0;
    this.highestBidderId = null;
    this.passedIds = new Set();
    this.trumpSuit = null; // 'S' | 'H' | 'D' | 'C'
    this.trumpRevealed = false;
    this.trumpRevealedBy = null;
    this.pairDeclaredBy = null; // Team 'A' or 'B' if Royal Marriage declared

    this.trickNumber = 0;
    this.currentTrick = []; // [{ playerId, seat, card }]
    this.leadSuit = null;
    this.lastTrick = null;
    this.trickWinnerId = null;
    this.trickPausePending = false;
    this.tricksWon = { A: 0, B: 0 };
    this.roundPoints = { A: 0, B: 0 };
    this.lastRoundSummary = null;
    this.roundEndRevealEndsAt = null;
    this.roundEndRevealDurationMs = 10000;
    this.matchWinnerTeam = null;

    this.actionLog = [];
  }

  addLog(message) {
    this.actionLog.push({
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      time: new Date().toLocaleTimeString('en-US', {
        hour12: false,
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit'
      }),
      message
    });
    if (this.actionLog.length > 50) this.actionLog.shift();
  }

  getTeamForSeat(seat) {
    return seat % 2 === 0 ? 'A' : 'B';
  }

  addPlayer({ id, name, isBot = false, avatar = null }) {
    if (this.phase !== T29_PHASES.LOBBY) {
      return { error: '29 match has already started.' };
    }
    if (this.players.length >= 4) {
      return { error: '29 table is full (4/4 players).' };
    }
    const seat = this.players.length;
    const team = this.getTeamForSeat(seat);
    const player = {
      id,
      name: String(name || `Player ${seat + 1}`).trim().slice(0, 18),
      isBot,
      avatar: avatar || T29_BOT_AVATARS[seat % T29_BOT_AVATARS.length],
      seat,
      team,
      hand: [],
      connected: true,
      lastAction: ''
    };
    this.players.push(player);
    this.addLog(`${player.name} joined Team ${team} (Seat ${seat + 1}).`);
    return { player };
  }

  fillBots() {
    let botIdx = 0;
    while (this.players.length < 4) {
      const seat = this.players.length;
      const usedNames = new Set(this.players.map((p) => p.name));
      let bName = T29_BOT_NAMES[botIdx % T29_BOT_NAMES.length];
      while (usedNames.has(bName)) {
        botIdx++;
        bName = `Bot ${botIdx + 1}`;
      }
      this.addPlayer({
        id: `t29bot-${crypto.randomBytes(3).toString('hex')}`,
        name: bName,
        isBot: true,
        avatar: T29_BOT_AVATARS[seat % T29_BOT_AVATARS.length]
      });
      botIdx++;
    }
  }

  removeLastBot() {
    if (this.phase !== T29_PHASES.LOBBY) return false;
    for (let i = this.players.length - 1; i >= 0; i--) {
      if (this.players[i].isBot) {
        const [removed] = this.players.splice(i, 1);
        this.players.forEach((p, idx) => {
          p.seat = idx;
          p.team = this.getTeamForSeat(idx);
        });
        this.addLog(`Removed bot ${removed.name}.`);
        return true;
      }
    }
    return false;
  }

  /**
   * Host-only in LOBBY: Switch a player to the opposite team by swapping seats
   * so partners always sit across from each other (Team A = seats 0 & 2, Team B = seats 1 & 3).
   */
  togglePlayerTeam(targetPlayerId) {
    if (this.phase !== T29_PHASES.LOBBY) {
      return { error: 'Teams can only be paired in the Waiting Room.' };
    }
    const idx = this.players.findIndex((p) => p.id === targetPlayerId);
    if (idx === -1) return { error: 'Player not found.' };
    if (this.players.length < 2) return { error: 'Need at least 2 players to swap teams.' };

    const targetTeam = this.players[idx].team;
    // Find a player on the opposite team to swap seats with (prefer non-host if possible)
    let swapIdx = -1;
    for (let i = this.players.length - 1; i >= 0; i--) {
      if (i !== idx && this.players[i].team !== targetTeam) {
        swapIdx = i;
        break;
      }
    }
    if (swapIdx === -1) return { error: 'No player on the opposite team to swap with.' };

    const tmp = this.players[idx];
    this.players[idx] = this.players[swapIdx];
    this.players[swapIdx] = tmp;

    this.players.forEach((p, i) => {
      p.seat = i;
      p.team = this.getTeamForSeat(i);
    });
    this.addLog(`⇄ Host swapped ${this.players[idx].name} (Team ${this.players[idx].team}) & ${this.players[swapIdx].name} (Team ${this.players[swapIdx].team}).`);
    return { ok: true };
  }

  /**
   * Host-only in LOBBY: Randomize 2v2 team pairs using CSPRNG.
   */
  randomizePairs() {
    if (this.phase !== T29_PHASES.LOBBY) return { error: 'Only available in Waiting Room.' };
    if (this.players.length < 2) return { error: 'Need at least 2 players.' };
    for (let i = this.players.length - 1; i > 0; i--) {
      const j = crypto.randomInt(0, i + 1);
      const tmp = this.players[i];
      this.players[i] = this.players[j];
      this.players[j] = tmp;
    }
    this.players.forEach((p, i) => {
      p.seat = i;
      p.team = this.getTeamForSeat(i);
    });
    this.addLog('🎲 Host randomized Team A & Team B pairs!');
    return { ok: true };
  }

  removePlayer(playerId) {
    const idx = this.players.findIndex((p) => p.id === playerId);
    if (idx === -1) return false;
    if (this.phase === T29_PHASES.LOBBY) {
      const [removed] = this.players.splice(idx, 1);
      this.players.forEach((p, i) => {
        p.seat = i;
        p.team = this.getTeamForSeat(i);
      });
      this.addLog(`${removed.name} left the lobby.`);
      return true;
    }
    // Mid-match disconnect: turn seat into AI bot so match continues smoothly!
    const p = this.players[idx];
    p.connected = false;
    p.isBot = true;
    p.name = `${p.name.replace(/ \(AI\)$/, '')} (AI)`;
    this.addLog(`${p.name} disconnected — AI took over the seat.`);
    return true;
  }

  startRound() {
    if (this.players.length < 4) {
      return { error: '29 requires exactly 4 players (add AI Bots or invite friends).' };
    }
    if (this.phase === T29_PHASES.MATCH_OVER) {
      this.teamScores = { A: 0, B: 0 };
      this.roundNumber = 0;
      this.matchWinnerTeam = null;
    }

    this.roundNumber += 1;
    // Randomize initial dealer on Round #1 via CSPRNG so first bidder is never predictable!
    this.dealerIndex = this.dealerIndex < 0
      ? crypto.randomInt(0, 4)
      : (this.dealerIndex + 1) % 4;
    this.deck = new Crypto29Deck();
    this.shuffleMeta = {
      shuffleId: this.deck.shuffleId,
      commitmentHash: this.deck.commitmentHash.slice(0, 16)
    };
    this.shuffleProof = null;

    // Deal first 4 cards to each player for Bidding
    for (const p of this.players) {
      p.hand = [];
      p.lastAction = '';
    }
    for (let c = 0; c < 4; c++) {
      for (let i = 0; i < 4; i++) {
        const seatIdx = (this.dealerIndex + 1 + i) % 4;
        this.players[seatIdx].hand.push(this.deck.dealOne());
      }
    }
    this._sortAllHands();

    this.highestBid = 0;
    this.highestBidderId = null;
    this.passedIds = new Set();
    this.trumpSuit = null;
    this.trumpRevealed = false;
    this.trumpRevealedBy = null;
    this.pairDeclaredBy = null;
    this.trickNumber = 0;
    this.currentTrick = [];
    this.leadSuit = null;
    this.lastTrick = null;
    this.trickWinnerId = null;
    this.trickPausePending = false;
    this.tricksWon = { A: 0, B: 0 };
    this.roundPoints = { A: 0, B: 0 };
    this.lastRoundSummary = null;
    this.roundEndRevealEndsAt = null;

    this.phase = T29_PHASES.BIDDING;
    this.currentTurnIndex = (this.dealerIndex + 1) % 4;
    this.addLog(`--- Round #${this.roundNumber} --- 4 cards dealt. Bidding started (16–28)!`);
    return { ok: true };
  }

  _sortAllHands() {
    const suitOrder = { S: 0, H: 1, C: 2, D: 3 };
    for (const p of this.players) {
      p.hand.sort((a, b) => {
        if (suitOrder[a.suit] !== suitOrder[b.suit]) return suitOrder[a.suit] - suitOrder[b.suit];
        return b.power - a.power;
      });
    }
  }

  handleBid(playerId, action, amount = 0) {
    if (this.phase !== T29_PHASES.BIDDING) return { error: 'Not in bidding phase.' };
    const current = this.players[this.currentTurnIndex];
    if (!current || current.id !== playerId) return { error: 'Not your turn to bid.' };

    if (action === 'pass') {
      this.passedIds.add(playerId);
      current.lastAction = 'Pass';
      this.addLog(`${current.name} passed.`);
    } else if (action === 'bid') {
      const bid = Math.floor(Number(amount));
      const minBid = this.highestBid > 0 ? this.highestBid + 1 : 16;
      if (!Number.isFinite(bid) || bid < minBid || bid > 28) {
        return { error: `Bid must be between ${minBid} and 28.` };
      }
      this.highestBid = bid;
      this.highestBidderId = playerId;
      current.lastAction = `Bid ${bid}`;
      this.addLog(`${current.name} bid ${bid}!`);
    } else {
      return { error: 'Invalid bid action.' };
    }

    // Check if bidding is finished
    const activeBidders = this.players.filter((p) => !this.passedIds.has(p.id));
    if (this.highestBid === 28 || (this.highestBidderId && activeBidders.length === 1)) {
      this._finishBidding();
      return { ok: true };
    }
    if (activeBidders.length === 0) {
      // Everyone passed: dealer is forced to call 16
      const dealer = this.players[this.dealerIndex];
      this.highestBid = 16;
      this.highestBidderId = dealer.id;
      dealer.lastAction = 'Forced 16';
      this.addLog(`All passed! Dealer ${dealer.name} takes minimum bid 16.`);
      this._finishBidding();
      return { ok: true };
    }

    // Advance to next non-passed bidder
    let nextIdx = (this.currentTurnIndex + 1) % 4;
    for (let i = 0; i < 4; i++) {
      if (!this.passedIds.has(this.players[nextIdx].id)) break;
      nextIdx = (nextIdx + 1) % 4;
    }
    this.currentTurnIndex = nextIdx;
    return { ok: true };
  }

  _finishBidding() {
    const bidderIdx = this.players.findIndex((p) => p.id === this.highestBidderId);
    this.phase = T29_PHASES.CHOOSE_TRUMP;
    this.currentTurnIndex = bidderIdx >= 0 ? bidderIdx : 0;
    const bidder = this.players[this.currentTurnIndex];
    this.addLog(`🏆 ${bidder.name} won the bid at ${this.highestBid}! Choosing secret Trump suit...`);
  }

  handleSetTrump(playerId, suitCode) {
    if (this.phase !== T29_PHASES.CHOOSE_TRUMP) return { error: 'Not in trump selection phase.' };
    const current = this.players[this.currentTurnIndex];
    if (!current || current.id !== playerId) return { error: 'Only the bid winner chooses Trump.' };
    if (!T29_SUITS.some((s) => s.code === suitCode)) return { error: 'Invalid suit.' };

    this.trumpSuit = suitCode;
    this.trumpRevealed = false;
    this.trumpRevealedBy = null;
    current.lastAction = 'Trump Set 🔒';

    // Deal remaining 4 cards to each player (total 8 cards each)
    for (let c = 0; c < 4; c++) {
      for (let i = 0; i < 4; i++) {
        const seatIdx = (this.dealerIndex + 1 + i) % 4;
        if (this.deck && this.deck.cards.length > 0) {
          this.players[seatIdx].hand.push(this.deck.dealOne());
        }
      }
    }
    this._sortAllHands();

    this.phase = T29_PHASES.PLAYING;
    this.trickNumber = 1;
    this.currentTrick = [];
    this.leadSuit = null;
    // Player to left of dealer leads trick 1 (authentic 29 rule)
    this.currentTurnIndex = (this.dealerIndex + 1) % 4;
    this.addLog(`🔒 Secret Trump set! Remaining 4 cards dealt. ${this.players[this.currentTurnIndex].name} leads Trick 1.`);
    return { ok: true };
  }

  canDeclarePair(playerId) {
    if (this.phase !== T29_PHASES.PLAYING || this.trickPausePending) return false;
    if (!this.trumpRevealed || !this.trumpSuit || this.pairDeclaredBy) return false;
    const current = this.players[this.currentTurnIndex];
    if (!current || current.id !== playerId) return false;
    const hasK = current.hand.some((c) => c.suit === this.trumpSuit && c.label === 'K');
    const hasQ = current.hand.some((c) => c.suit === this.trumpSuit && c.label === 'Q');
    return hasK && hasQ;
  }

  handleDeclarePair(playerId) {
    if (!this.canDeclarePair(playerId)) {
      return { error: 'You must hold both K and Q of the revealed Trump suit on your turn to show Pair.' };
    }
    const p = this.players.find((pl) => pl.id === playerId);
    this.pairDeclaredBy = p.team;
    const bidder = this.players.find((pl) => pl.id === this.highestBidderId);
    if (bidder && p.team === bidder.team) {
      this.highestBid = Math.max(16, this.highestBid - 4);
      p.lastAction = 'Pair (-4) 👑';
      this.addLog(`👑 ${p.name} showed Royal Pair (K+Q of Trump)! Target reduced by 4 → ${this.highestBid}.`);
    } else {
      this.highestBid = Math.min(28, this.highestBid + 4);
      p.lastAction = 'Pair (+4) 👑';
      this.addLog(`👑 ${p.name} showed Royal Pair (K+Q of Trump)! Target raised by 4 → ${this.highestBid}.`);
    }
    return { ok: true };
  }

  canRevealTrump(playerId) {
    if (this.phase !== T29_PHASES.PLAYING || this.trickPausePending) return false;
    if (this.trumpRevealed) return false;
    const current = this.players[this.currentTurnIndex];
    if (!current || current.id !== playerId) return false;
    if (!this.leadSuit) return false; // Cannot reveal trump when leading a trick
    const hasLeadSuit = current.hand.some((c) => c.suit === this.leadSuit);
    return !hasLeadSuit;
  }

  handleRevealTrump(playerId) {
    if (!this.canRevealTrump(playerId)) {
      return { error: 'You can only reveal Trump when you have no cards of the lead suit.' };
    }
    const current = this.players[this.currentTurnIndex];
    this.trumpRevealed = true;
    this.trumpRevealedBy = playerId;
    const suitObj = T29_SUITS.find((s) => s.code === this.trumpSuit);
    current.lastAction = `Showed ${suitObj?.symbol || this.trumpSuit}`;
    this.addLog(`🃏 ${current.name} revealed TRUMP: ${suitObj?.symbol} ${suitObj?.name}!`);
    return { ok: true };
  }

  getLegalCardCodes(playerId) {
    if (this.phase !== T29_PHASES.PLAYING || this.trickPausePending) return [];
    const current = this.players[this.currentTurnIndex];
    if (!current || current.id !== playerId) return [];
    if (!this.leadSuit) {
      // Authentic 29 rule: Bidder cannot lead hidden Trump while Trump is still secret (unless only Trump remains)
      if (!this.trumpRevealed && this.highestBidderId === playerId && this.trumpSuit) {
        const nonTrumps = current.hand.filter((c) => c.suit !== this.trumpSuit);
        if (nonTrumps.length > 0) {
          return nonTrumps.map((c) => c.code);
        }
      }
      return current.hand.map((c) => c.code);
    }
    const matching = current.hand.filter((c) => c.suit === this.leadSuit);
    if (matching.length > 0) {
      return matching.map((c) => c.code);
    }
    // Authentic 29 rule: If this player JUST revealed trump on this trick and has a trump card, must play trump!
    if (this.trumpRevealed && this.trumpRevealedBy === playerId) {
      const trumps = current.hand.filter((c) => c.suit === this.trumpSuit);
      if (trumps.length > 0) {
        return trumps.map((c) => c.code);
      }
    }
    return current.hand.map((c) => c.code);
  }

  handlePlayCard(playerId, cardCode, opts = {}) {
    if (this.phase !== T29_PHASES.PLAYING) return { error: 'Not in playing phase.' };
    if (this.trickPausePending) return { error: 'Completing current trick...' };
    const current = this.players[this.currentTurnIndex];
    if (!current || current.id !== playerId) return { error: 'Not your turn to play.' };

    const legal = this.getLegalCardCodes(playerId);
    if (!legal.includes(cardCode)) {
      return { error: 'You must follow the lead suit (or play Trump after revealing).' };
    }

    const cardIdx = current.hand.findIndex((c) => c.code === cardCode);
    if (cardIdx === -1) return { error: 'Card not in your hand.' };

    const [card] = current.hand.splice(cardIdx, 1);
    if (this.currentTrick.length === 0) {
      this.leadSuit = card.suit;
    }

    if (this.trumpRevealedBy === playerId) {
      this.trumpRevealedBy = null;
    }

    this.currentTrick.push({
      playerId: current.id,
      name: current.name,
      seat: current.seat,
      team: current.team,
      card
    });
    current.lastAction = `${card.label}${card.symbol}`;

    if (this.currentTrick.length < 4) {
      this.currentTurnIndex = (this.currentTurnIndex + 1) % 4;
      return { ok: true, trickComplete: false };
    }

    // Resolve completed 4-card trick
    const winnerEntry = this._evaluateTrickWinner(this.currentTrick);
    const trickCardPoints = this.currentTrick.reduce((sum, e) => sum + e.card.points, 0);
    const lastTrickBonus = this.trickNumber === 8 ? 1 : 0;
    const totalTrickPoints = trickCardPoints + lastTrickBonus;

    this.roundPoints[winnerEntry.team] += totalTrickPoints;
    this.tricksWon[winnerEntry.team] += 1;
    this.trickWinnerId = winnerEntry.playerId;
    this.lastTrick = {
      trickNumber: this.trickNumber,
      cards: [...this.currentTrick],
      winnerId: winnerEntry.playerId,
      winnerName: winnerEntry.name,
      winnerTeam: winnerEntry.team,
      points: totalTrickPoints
    };

    this.addLog(
      `Trick #${this.trickNumber}: ${winnerEntry.name} (Team ${winnerEntry.team}) won with ${winnerEntry.card.label}${winnerEntry.card.symbol} (+${totalTrickPoints} pts${lastTrickBonus ? ', incl. +1 last hand' : ''}).`
    );

    // Optional real-life 1.4s trick pause so players see all 4 cards & winning card clearly!
    if (opts.pauseBetweenTricks) {
      this.trickPausePending = true;
      this.currentTurnIndex = -1;
      return { ok: true, trickComplete: true, pausePending: true };
    }

    return this.finishTrickPause();
  }

  finishTrickPause() {
    this.trickPausePending = false;
    const winnerId = this.trickWinnerId;
    this.trickWinnerId = null;
    this.currentTrick = [];
    this.leadSuit = null;

    if (this.trickNumber >= 8) {
      this._finishRound();
      return { ok: true, trickComplete: true, roundComplete: true };
    }

    this.trickNumber += 1;
    const winnerSeatIdx = this.players.findIndex((p) => p.id === winnerId);
    this.currentTurnIndex = winnerSeatIdx >= 0 ? winnerSeatIdx : 0;
    return { ok: true, trickComplete: true, roundComplete: false };
  }

  _evaluateTrickWinner(trick) {
    let best = trick[0];
    const lead = trick[0].card.suit;
    for (let i = 1; i < trick.length; i++) {
      const curr = trick[i];
      const bestIsTrump = this.trumpRevealed && best.card.suit === this.trumpSuit;
      const currIsTrump = this.trumpRevealed && curr.card.suit === this.trumpSuit;

      if (currIsTrump && !bestIsTrump) {
        best = curr;
      } else if (currIsTrump && bestIsTrump) {
        if (curr.card.power > best.card.power) best = curr;
      } else if (!bestIsTrump && curr.card.suit === lead && curr.card.power > best.card.power) {
        best = curr;
      }
    }
    return best;
  }

  _finishRound() {
    this.trumpRevealed = true; // Always show trump at round end
    this.shuffleProof = this.deck ? this.deck.getProof() : null;
    const bidder = this.players.find((p) => p.id === this.highestBidderId) || this.players[0];
    const bidTeam = bidder.team;
    const oppTeam = bidTeam === 'A' ? 'B' : 'A';
    const bidTeamPts = this.roundPoints[bidTeam];
    const bidSucceeded = bidTeamPts >= this.highestBid;

    if (bidSucceeded) {
      const bonus = this.tricksWon[bidTeam] === 8 ? 2 : 1; // Real-life Capot (all 8 tricks = +2!)
      this.teamScores[bidTeam] += bonus;
    } else {
      this.teamScores[bidTeam] -= 1;
    }

    const suitObj = T29_SUITS.find((s) => s.code === this.trumpSuit);
    this.lastRoundSummary = {
      roundNumber: this.roundNumber,
      bidderName: bidder.name,
      bidTeam,
      bidAmount: this.highestBid,
      trumpSuit: this.trumpSuit,
      trumpSymbol: suitObj?.symbol || '',
      pointsA: this.roundPoints.A,
      pointsB: this.roundPoints.B,
      bidSucceeded,
      teamScores: { ...this.teamScores }
    };

    this.addLog(
      bidSucceeded
        ? `🏆 Team ${bidTeam} MADE the bid (${bidTeamPts}/${this.highestBid})! +1 Match Point.`
        : `💥 Team ${bidTeam} FAILED the bid (${bidTeamPts}/${this.highestBid})! -1 Match Point.`
    );

    // Check match victory (+6 or opponent drops to -6)
    if (this.teamScores.A >= this.targetScore || this.teamScores.B <= -this.targetScore) {
      this.matchWinnerTeam = 'A';
      this.phase = T29_PHASES.MATCH_OVER;
      this.currentTurnIndex = -1;
      this.roundEndRevealEndsAt = null;
      this.addLog(`🎉 TEAM A WINS THE 29 MATCH (${this.teamScores.A} vs ${this.teamScores.B})!`);
    } else if (this.teamScores.B >= this.targetScore || this.teamScores.A <= -this.targetScore) {
      this.matchWinnerTeam = 'B';
      this.phase = T29_PHASES.MATCH_OVER;
      this.currentTurnIndex = -1;
      this.roundEndRevealEndsAt = null;
      this.addLog(`🎉 TEAM B WINS THE 29 MATCH (${this.teamScores.B} vs ${this.teamScores.A})!`);
    } else {
      this.phase = T29_PHASES.ROUND_END;
      this.currentTurnIndex = -1;
      this.roundEndRevealEndsAt = Date.now() + this.roundEndRevealDurationMs;
    }
  }

  getStateForPlayer(viewerId) {
    const me = this.players.find((p) => p.id === viewerId);
    const current = this.players[this.currentTurnIndex];
    const isMyTurn = Boolean(me && current && current.id === me.id);
    const minBid = this.highestBid > 0 ? this.highestBid + 1 : 16;

    const trumpSuitObj = this.trumpSuit ? T29_SUITS.find((s) => s.code === this.trumpSuit) : null;
    const canSeeTrump =
      this.trumpRevealed ||
      this.phase === T29_PHASES.ROUND_END ||
      this.phase === T29_PHASES.MATCH_OVER ||
      (this.highestBidderId && viewerId === this.highestBidderId);

    return {
      gameType: '29',
      roomId: this.roomId,
      phase: this.phase,
      roundNumber: this.roundNumber,
      trickNumber: this.trickNumber,
      targetScore: this.targetScore,
      teamScores: { ...this.teamScores },
      roundPoints: { ...this.roundPoints },
      highestBid: this.highestBid,
      highestBidderId: this.highestBidderId,
      highestBidderName: this.players.find((p) => p.id === this.highestBidderId)?.name || null,
      trumpRevealed: this.trumpRevealed,
      trumpSuit: canSeeTrump ? this.trumpSuit : null,
      trumpSymbol: canSeeTrump && trumpSuitObj ? trumpSuitObj.symbol : null,
      trumpName: canSeeTrump && trumpSuitObj ? trumpSuitObj.name : null,
      leadSuit: this.leadSuit,
      currentTrick: this.currentTrick,
      trickWinnerId: this.trickWinnerId,
      trickPausePending: this.trickPausePending,
      tricksWon: { ...this.tricksWon },
      pairDeclaredBy: this.pairDeclaredBy,
      lastTrick: this.lastTrick,
      lastRoundSummary: this.lastRoundSummary,
      roundEndRevealEndsAt: this.roundEndRevealEndsAt,
      matchWinnerTeam: this.matchWinnerTeam,
      shuffleMeta: this.shuffleMeta,
      shuffleProof: this.shuffleProof,
      serverNow: Date.now(),
      players: this.players.map((p, idx) => ({
        id: p.id,
        name: p.name,
        isBot: p.isBot,
        avatar: p.avatar,
        seat: p.seat,
        team: p.team,
        cardCount: p.hand.length,
        hand: p.id === viewerId ? p.hand : null,
        connected: p.connected,
        lastAction: p.lastAction,
        isDealer: idx === this.dealerIndex,
        isCurrentTurn: idx === this.currentTurnIndex,
        isBidder: p.id === this.highestBidderId,
        hasPassed: this.passedIds.has(p.id)
      })),
      validActions: {
        isMyTurn,
        canBid: isMyTurn && this.phase === T29_PHASES.BIDDING && minBid <= 28,
        minBid,
        maxBid: 28,
        canPass: isMyTurn && this.phase === T29_PHASES.BIDDING,
        canChooseTrump: isMyTurn && this.phase === T29_PHASES.CHOOSE_TRUMP,
        canRevealTrump: this.canRevealTrump(viewerId),
        canDeclarePair: this.canDeclarePair(viewerId),
        legalCards: this.getLegalCardCodes(viewerId)
      },
      actionLog: this.actionLog.slice(-15)
    };
  }
}

module.exports = {
  TwentyNineGame,
  Crypto29Deck,
  T29_PHASES,
  T29_SUITS,
  T29_RANKS
};
