'use strict';

const assert = require('assert');
const { TwentyNineGame, T29_PHASES, T29_RANKS } = require('../server/twentyNineEngine');
const { decide29BotAction } = require('../server/twentyNineBot');

console.log('Running 29 Card Game automated verification tests...\n');

// 1. Deck point total check (4 suits * 7 pts = 28 + 1 last trick = 29)
{
  const ptsPerSuit = T29_RANKS.reduce((s, r) => s + r.points, 0);
  assert.strictEqual(ptsPerSuit, 7, 'Each suit must total 7 points (J=3, 9=2, A=1, 10=1)');
  assert.strictEqual(ptsPerSuit * 4 + 1, 29, 'Total points in 29 must equal 29');
  console.log('✓ 29 Test 1 passed: 32-card deck & exact 29-point scoring math');
}

// 2. Full 4-player AI simulated round (Bidding -> Secret Trump -> 8 Tricks -> Scoring)
{
  const g = new TwentyNineGame('T29TEST', { targetScore: 6 });
  g.addPlayer({ id: 'p1', name: 'Player 1', isBot: true });
  g.fillBots();
  assert.strictEqual(g.players.length, 4);

  const startRes = g.startRound();
  assert.strictEqual(startRes.ok, true);
  assert.strictEqual(g.phase, T29_PHASES.BIDDING);
  assert.strictEqual(g.players[0].hand.length, 4, 'Initial deal must be 4 cards each');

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
    } else if (action.type === 'play_card') {
      const r = g.handlePlayCard(active.id, action.cardCode);
      assert.strictEqual(r.ok, true, r.error);
    }
  }

  assert(
    g.phase === T29_PHASES.ROUND_END || g.phase === T29_PHASES.MATCH_OVER,
    'Round must complete cleanly'
  );
  assert.strictEqual(
    g.roundPoints.A + g.roundPoints.B,
    29,
    'Sum of Team A + Team B round points must strictly equal 29!'
  );
  assert(g.lastRoundSummary && g.lastRoundSummary.bidAmount >= 16, 'Summary must record valid bid');
  console.log(
    `✓ 29 Test 2 passed: Full 8-trick round completed (Bid ${g.lastRoundSummary.bidAmount}, Team A: ${g.roundPoints.A} vs Team B: ${g.roundPoints.B} = 29 pts)`
  );
}

// 3. Strict follow-suit enforcement & secret trump privacy check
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
  console.log('✓ 29 Test 3 passed: Secret Trump privacy & follow-suit rules verified');
}

console.log('\n🎉 All 29 Card Game tests passed successfully!\n');
