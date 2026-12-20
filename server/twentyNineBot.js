const { T29_PHASES } = require('./twentyNineEngine');

/**
 * Smart AI Bot for authentic 29 Card Game (Bidding, Trump Selection, and Trick Play).
 */
function decide29BotAction(game, bot) {
  if (!game || !bot) return null;

  // 1) BIDDING (evaluates initial 4-card hand strength)
  if (game.phase === T29_PHASES.BIDDING) {
    const minBid = game.highestBid > 0 ? game.highestBid + 1 : 16;
    if (minBid > 28) return { type: 'bid', action: 'pass' };

    const suitCounts = { S: 0, H: 0, D: 0, C: 0 };
    let pts = 0;
    let jacks = 0;
    let nines = 0;
    for (const c of bot.hand) {
      suitCounts[c.suit] = (suitCounts[c.suit] || 0) + 1;
      pts += c.points;
      if (c.label === 'J') jacks++;
      if (c.label === '9') nines++;
    }
    const maxSuitCount = Math.max(...Object.values(suitCounts));

    // Estimate comfortable maximum bid
    let maxWilling = 15;
    if (jacks >= 2 && maxSuitCount >= 2) maxWilling = 20;
    else if (jacks >= 1 && (nines >= 1 || maxSuitCount >= 3)) maxWilling = 18;
    else if (pts >= 5 || maxSuitCount >= 3) maxWilling = 17;
    else if (pts >= 3 && game.highestBid === 0) maxWilling = 16;

    if (minBid <= maxWilling) {
      return { type: 'bid', action: 'bid', amount: minBid };
    }
    return { type: 'bid', action: 'pass' };
  }

  // 2) CHOOSE TRUMP (pick suit with highest combined count + point power)
  if (game.phase === T29_PHASES.CHOOSE_TRUMP) {
    const scores = { S: 0, H: 0, D: 0, C: 0 };
    for (const c of bot.hand) {
      scores[c.suit] += 3 + c.power * 0.6 + c.points * 1.5;
    }
    let bestSuit = 'S';
    let bestVal = -1;
    for (const [s, val] of Object.entries(scores)) {
      if (val > bestVal) {
        bestVal = val;
        bestSuit = s;
      }
    }
    return { type: 'set_trump', suit: bestSuit };
  }

  // 3) PLAYING TRICK
  if (game.phase === T29_PHASES.PLAYING) {
    const trick = game.currentTrick || [];
    const legalCodes = game.getLegalCardCodes(bot.id);
    const legalCards = bot.hand.filter((c) => legalCodes.includes(c.code));
    if (legalCards.length === 0) return null;

    // Leading a trick: play strong Jack or safe low card
    if (trick.length === 0) {
      const nonTrumps = game.trumpRevealed
        ? legalCards.filter((c) => c.suit !== game.trumpSuit)
        : legalCards;
      const pool = nonTrumps.length > 0 ? nonTrumps : legalCards;
      const jack = pool.find((c) => c.label === 'J');
      if (jack) return { type: 'play_card', cardCode: jack.code };
      // Otherwise lead lowest non-point card to probe
      const sortedLow = [...pool].sort((a, b) => a.points - b.points || a.power - b.power);
      return { type: 'play_card', cardCode: sortedLow[0].code };
    }

    // Check who is currently winning the trick
    const currentWinner = game._evaluateTrickWinner(trick);
    const partnerWinning = currentWinner.team === bot.team;
    const trickPoints = trick.reduce((s, e) => s + e.card.points, 0);

    // If void in lead suit and trump is hidden: reveal trump if opponents are winning points!
    if (game.canRevealTrump(bot.id) && !partnerWinning && (trickPoints >= 2 || trick.length >= 2)) {
      return { type: 'reveal_trump' };
    }

    // If partner is winning, throw points (10/A) or lowest card safely
    if (partnerWinning) {
      const safePoints = legalCards
        .filter((c) => c.points > 0 && c.label !== 'J' && c.label !== '9')
        .sort((a, b) => b.points - a.points);
      if (safePoints.length > 0 && trick.length >= 2) {
        return { type: 'play_card', cardCode: safePoints[0].code };
      }
      const lowest = [...legalCards].sort((a, b) => a.points - b.points || a.power - b.power)[0];
      return { type: 'play_card', cardCode: lowest.code };
    }

    // Opponent is winning: try to beat with lowest winning card
    const winningOptions = legalCards.filter((c) => {
      const sim = [...trick, { playerId: bot.id, team: bot.team, card: c }];
      return game._evaluateTrickWinner(sim).playerId === bot.id;
    });

    if (winningOptions.length > 0) {
      const bestWin = winningOptions.sort((a, b) => a.power - b.power)[0];
      return { type: 'play_card', cardCode: bestWin.code };
    }

    // Cannot win: dump lowest point card
    const dump = [...legalCards].sort((a, b) => a.points - b.points || a.power - b.power)[0];
    return { type: 'play_card', cardCode: dump.code };
  }

  return null;
}

module.exports = { decide29BotAction };
