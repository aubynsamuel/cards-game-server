/* eslint-disable @typescript-eslint/no-require-imports */
const assert = require("node:assert/strict");
const { test } = require("node:test");
const MultiplayerCardsGame =
  require("../dist/game/MultiplayerGameClass").default;

test("reserves a player's turn before broadcasting the pending hand update", (t) => {
  const firstCard = { suit: "diamond", rank: "6", value: 6 };
  const secondCard = { suit: "spade", rank: "7", value: 7 };
  const player = {
    id: "player-1",
    name: "Player One",
    hands: [firstCard, secondCard],
    score: 0,
  };
  const opponent = {
    id: "player-2",
    name: "Player Two",
    hands: [],
    score: 0,
  };
  const game = new MultiplayerCardsGame([player, opponent], 10);
  game.currentControl = player;

  let repeatedPlay;
  let triedRepeatedPlay = false;
  game.setCallbacks({
    onStateChange: () => {
      if (!triedRepeatedPlay && game.players[0].hands.length === 1) {
        triedRepeatedPlay = true;
        repeatedPlay = game.playerPlayCard(player.id, secondCard, 0);
      }
    },
  });

  t.after(() => {
    for (const pending of game.pendingPlays.values()) {
      clearTimeout(pending.timer);
    }
  });

  const firstPlay = game.playerPlayCard(player.id, firstCard, 0);

  assert.equal(firstPlay.error, "");
  assert.equal(repeatedPlay.error, "Error");
  assert.match(repeatedPlay.message, /already played/i);
  assert.equal(game.players[0].hands.length, 1);
});
