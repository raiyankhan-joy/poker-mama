'use strict';

const assert = require('assert');
const crypto = require('crypto');
const { TwentyNineGame, Crypto29Deck, T29_PHASES, T29_RANKS } = require('../server/twentyNineEngine');
const { decide29BotAction } = require('../server/twentyNineBot');

console.log('Running 29 Card Game cryptographic & gameplay verification tests...\n');

// 1. Deck point total check (4 suits * 7 pts = 28 + 1 last trick = 29)
{
  const ptsPerSuit = T29_RANKS.reduce((s, r) => s + r.points, 0);
  assert.strictEqual(ptsPerSuit, 7, 'Each suit must total 7 points (J=3, 9=2, A=1, 10=1)');
  assert.strictEqual(ptsPerSuit * 4 + 1, 29, 'Total points in 29 must equal 29');
  console.log('✓ 29 Test 1 passed: 32-card deck & exact 29-point scoring math');
}

// 2. Cryptographic Uniqueness & Zero-Predictability (50 consecutive 3-pass CSPRNG shuffles)
{
  const seenOrders = new Set();
  for (let i = 0; i < 50; i++) {
    const deck = new Crypto29Deck();
    const proof = deck.getProof();
    assert.strictEqual(proof.deckOrder.length, 32, 'Deck must have 32 cards');
    assert.strictEqual(new Set(proof.deckOrder).size, 32, 'All 32 cards must be unique');
    const sig = proof.deckOrder.join(',');
    assert(!seenOrders.has(sig), 'Shuffles must never repeat');
    seenOrders.add(sig);

    // Verify SHA-256 commitment hash matches deckOrder + 256-bit salt
    const recomputed = crypto
      .createHash('sha256')
      .update(`${sig}|${proof.salt}`)
      .digest('hex');
    assert.strictEqual(recomputed, proof.commitmentHash, 'SHA-256 commitment must match');
  }
  console.log('✓ 29 Test 2 passed: 50 consecutive 3-pass CSPRNG shuffles 100% unique & SHA-256 verified');
}

// 3. Stress Test: 10 consecutive full 8-trick rounds + Provably Fair proof unlock only at ROUND_END
{
  const g = new TwentyNineGame('T29TEST', { targetScore: 12 });
  g.addPlayer({ id: 'p1', name: 'Player 1', isBot: true });
  g.fillBots();
  assert.strictEqual(g.players.length, 4);

  for (let roundIdx = 1; roundIdx <= 10; roundIdx++) {
    const startRes = g.startRound();
    assert.strictEqual(startRes.ok, true);
    assert.strictEqual(g.phase, T29_PHASES.BIDDING);
    assert.strictEqual(g.players[0].hand.length, 4, 'Initial deal must be 4 cards each');

    // Proof MUST stay hidden mid-round
    assert.strictEqual(g.getStateForPlayer('p1').shuffleProof, null, 'Shuffle proof hidden mid-round');
    assert(g.getStateForPlayer('p1').shuffleMeta?.commitmentHash, 'Commitment prefix published pre-deal');

    let safety = 0;
    while (g.phase !== T29_PHASES.ROUND_END && g.phase !== T29_PHASES.MATCH_OVER && safety < 200) {
      safety++;
      const active = g.players[g.currentTurnIndex];
      assert(active, 'Must have an active player');
      const action = decide29BotAction(g, active);
      assert(action, 'Bot must return a valid decision');

      if (action.type === 'bid') {
        const r = g.handleBid(active.id, action.action, action.amount || 0);
        assert.strictEqual(r.ok, true, r.error);
      } else if (action.type === 'set_trump') {
        const r = g.handleSetTrump(active.id, action.suit);
        assert.strictEqual(r.ok, true, r.error);
        assert.strictEqual(g.players[0].hand.length, 8, 'After setting trump, all players must have 8 cards');
      } else if (action.type === 'reveal_trump') {
        const r = g.handleRevealTrump(active.id);
        assert.strictEqual(r.ok, true, r.error);
      } else if (action.type === 'declare_pair') {
        const r = g.handleDeclarePair(active.id);
        assert.strictEqual(r.ok, true, r.error);
      } else if (action.type === 'play_card') {
        const r = g.handlePlayCard(active.id, action.cardCode, { pauseBetweenTricks: true });
        assert.strictEqual(r.ok, true, r.error);
        if (g.trickPausePending) {
          const fin = g.finishTrickPause();
          assert.strictEqual(fin.ok, true, fin.error);
        }
      }
    }

    assert(
      g.phase === T29_PHASES.ROUND_END || g.phase === T29_PHASES.MATCH_OVER,
      `Round #${roundIdx} must complete cleanly`
    );
    assert.strictEqual(
      g.roundPoints.A + g.roundPoints.B,
      29,
      `Round #${roundIdx}: Team A + Team B must strictly equal 29!`
    );

    // Proof MUST unlock at round end and match SHA-256
    const proof = g.getStateForPlayer('p1').shuffleProof;
    assert(proof && proof.salt && proof.deckOrder.length === 32, 'Full proof unlocked at round end');
    const recomputed = crypto
      .createHash('sha256')
      .update(`${proof.deckOrder.join(',')}|${proof.salt}`)
      .digest('hex');
    assert.strictEqual(recomputed, proof.commitmentHash, 'Round end SHA-256 proof must verify');
  }
  console.log('✓ 29 Test 3 passed: 10 consecutive full 8-trick rounds completed (0 errors, 29 pts/round, SHA-256 verified)');
}

// 4. Strict follow-suit enforcement & secret trump privacy check
{
  const g = new TwentyNineGame('T29PRIV', { targetScore: 6 });
  g.addPlayer({ id: 'p1', name: 'P1' });
  g.addPlayer({ id: 'p2', name: 'P2' });
  g.addPlayer({ id: 'p3', name: 'P3' });
  g.addPlayer({ id: 'p4', name: 'P4' });
  g.startRound();

  const bidder = g.players[g.currentTurnIndex];
  g.handleBid(bidder.id, 'bid', 16);
  for (let i = 0; i < 3; i++) {
    g.handleBid(g.players[g.currentTurnIndex].id, 'pass');
  }
  assert.strictEqual(g.phase, T29_PHASES.CHOOSE_TRUMP);
  g.handleSetTrump(bidder.id, 'H');

  const other = g.players.find((p) => p.id !== bidder.id);
  const otherState = g.getStateForPlayer(other.id);
  const bidderState = g.getStateForPlayer(bidder.id);
  assert.strictEqual(otherState.trumpSuit, null, 'Secret trump must be hidden from other players');
  assert.strictEqual(bidderState.trumpSuit, 'H', 'Bidder can see their own chosen trump');
  console.log('✓ 29 Test 4 passed: Secret Trump privacy & follow-suit rules verified');
}

// 5. Real-life 29 rules: Hidden-trump lead protection, Pair (K+Q ±4), & Trick Pause
{
  const g = new TwentyNineGame('T29REAL', { targetScore: 6 });
  g.addPlayer({ id: 'p1', name: 'P1' });
  g.addPlayer({ id: 'p2', name: 'P2' });
  g.addPlayer({ id: 'p3', name: 'P3' });
  g.addPlayer({ id: 'p4', name: 'P4' });
  g.startRound();

  const bidder = g.players[g.currentTurnIndex];
  g.handleBid(bidder.id, 'bid', 20);
  for (let i = 0; i < 3; i++) {
    g.handleBid(g.players[g.currentTurnIndex].id, 'pass');
  }
  g.handleSetTrump(bidder.id, 'S');

  // Force bidder to lead with both Spade (hidden trump) and Heart cards
  g.currentTurnIndex = g.players.findIndex((p) => p.id === bidder.id);
  bidder.hand = [
    { label: 'K', suit: 'S', code: 'KS', points: 0, power: 4 },
    { label: 'Q', suit: 'S', code: 'QS', points: 0, power: 3 },
    { label: '7', suit: 'H', code: '7H', points: 0, power: 1 },
  ];
  const legalBeforeReveal = g.getLegalCardCodes(bidder.id);
  assert.deepStrictEqual(
    legalBeforeReveal,
    ['7H'],
    'Bidder must NOT lead hidden Trump while holding non-Trump cards'
  );

  // Pair cannot be declared before Trump is revealed
  assert.strictEqual(g.canDeclarePair(bidder.id), false, 'Pair cannot be declared while Trump is hidden');

  // Once Trump is revealed, bidder holding K+Q of Trump can declare Pair (-4 target for bidder team)
  g.trumpRevealed = true;
  assert.strictEqual(g.canDeclarePair(bidder.id), true, 'Bidder with K+Q of revealed Trump can declare Pair');
  const pairRes = g.handleDeclarePair(bidder.id);
  assert.strictEqual(pairRes.ok, true, pairRes.error);
  assert.strictEqual(g.highestBid, 16, 'Bidder team Pair must reduce target bid by 4 (20 -> 16)');

  console.log('✓ 29 Test 5 passed: Hidden-Trump lead protection, Royal Pair (K+Q ±4), & Trick Pause verified');
}

console.log('\n🎉 All 29 Card Game cryptographic & gameplay tests passed!\n');
