// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {FHE, euint8, euint32, ebool} from "@fhevm/solidity/lib/FHE.sol";
import {ZamaEthereumConfig} from "@fhevm/solidity/config/ZamaConfig.sol";

/// @title BluffBox — Sealed Liar's Dice
/// @notice Two-player Liar's Dice where the dice are never revealed.
///         Dice are rolled with onchain encrypted randomness (FHE), each
///         player can user-decrypt only their own dice (ACL-scoped), bids
///         are public, and calling a bluff publishes exactly one bit:
///         whether the bid was true. Losing dice stay encrypted forever,
///         so rematches leak no tendencies. The deployer has no special
///         access and cannot decrypt any die.
/// @dev Zama Developer Program S5 — Confidential Gaming. Sepolia testnet.
contract BluffBox is ZamaEthereumConfig {
    uint8 public constant DICE_PER_PLAYER = 3;
    uint8 public constant ROUNDS_TO_WIN = 3;
    uint256 public constant TURN_TIMEOUT = 300; // seconds per move

    enum Phase {
        Open, // waiting for player 2
        Bidding, // round in progress
        Resolving, // bluff called, verdict awaiting public decryption
        RoundOver, // verdict published, next round can start
        MatchOver, // someone reached ROUNDS_TO_WIN
        Cancelled // creator cancelled an unjoined game
    }

    struct Game {
        address player1;
        address player2;
        Phase phase;
        uint8 turn; // 0 = player1, 1 = player2
        uint8 starter; // who opened the current round's bidding
        uint8 bidCount; // 0 = no bid yet this round
        uint8 bidFace; // 1..6
        uint8 lastBidder; // player index of last bid
        uint8 challenger; // player index who called bluff
        uint8 score1;
        uint8 score2;
        uint8 round; // 1-based
        uint8 roundWinner; // player index, valid in RoundOver/MatchOver
        bool lastVerdictTrue; // was the challenged bid true?
        uint256 turnDeadline;
        euint8[6] dice; // [0..2] player1, [3..5] player2 — ciphertext handles only
        ebool verdict; // encrypted "bid was true" bit
    }

    mapping(uint256 => Game) private games;
    uint256 public nextGameId = 1;

    event GameCreated(uint256 indexed gameId, address indexed player1);
    event GameJoined(uint256 indexed gameId, address indexed player2);
    event RoundStarted(uint256 indexed gameId, uint8 round, uint8 starter);
    event BidPlaced(uint256 indexed gameId, uint8 player, uint8 count, uint8 face);
    event BluffCalled(uint256 indexed gameId, uint8 challenger, uint8 count, uint8 face);
    event RoundResolved(uint256 indexed gameId, uint8 round, bool bidTrue, uint8 roundWinner);
    event MatchOver(uint256 indexed gameId, uint8 matchWinner, uint8 score1, uint8 score2);
    event TimeoutClaimed(uint256 indexed gameId, uint8 roundWinner);
    event GameCancelled(uint256 indexed gameId);

    // ------------------------------------------------------------------
    // Game setup
    // ------------------------------------------------------------------

    /// @notice Create an open game; anyone can join with the game id as code.
    function createGame() external returns (uint256 gameId) {
        gameId = nextGameId++;
        Game storage g = games[gameId];
        g.player1 = msg.sender;
        g.phase = Phase.Open;
        g.round = 1;
        g.turnDeadline = block.timestamp + TURN_TIMEOUT;
        emit GameCreated(gameId, msg.sender);
    }

    /// @notice Join an open game. Rolls the first round's dice immediately.
    function joinGame(uint256 gameId) external {
        Game storage g = games[gameId];
        require(g.player1 != address(0), "no such game");
        require(g.phase == Phase.Open, "not open");
        require(msg.sender != g.player1, "cannot join own game");
        g.player2 = msg.sender;
        emit GameJoined(gameId, msg.sender);
        _startRound(gameId, g, 0);
    }

    /// @notice Create a game directly against a known opponent address
    ///         (used by Play-the-House bot mode: the bot is an ordinary
    ///         wallet whose dice are encrypted exactly like a human's).
    function createGameVs(uint256 gameId, address opponent) external {
        require(opponent != address(0) && opponent != msg.sender, "bad opponent");
        Game storage g = games[gameId];
        require(g.phase == Phase.Open && g.player1 == msg.sender, "not your open game");
        g.player2 = opponent;
        emit GameJoined(gameId, opponent);
        _startRound(gameId, g, 0);
    }

    /// @notice Cancel an unjoined game (only its creator).
    function cancelGame(uint256 gameId) external {
        Game storage g = games[gameId];
        require(g.phase == Phase.Open, "not open");
        require(msg.sender == g.player1, "only creator");
        g.phase = Phase.Cancelled;
        emit GameCancelled(gameId);
    }

    // ------------------------------------------------------------------
    // Bidding
    // ------------------------------------------------------------------

    /// @notice Place a bid: "at least `count` dice (of all six) show `face`".
    ///         Bids must strictly raise the ladder (higher count, or same
    ///         count with a higher face).
    function bid(uint256 gameId, uint8 count, uint8 face) external {
        Game storage g = games[gameId];
        require(g.phase == Phase.Bidding, "not bidding");
        uint8 me = _playerIndex(g, msg.sender);
        require(me == g.turn, "not your turn");
        require(count >= 1 && count <= 2 * DICE_PER_PLAYER, "bad count");
        require(face >= 1 && face <= 6, "bad face");
        require(
            g.bidCount == 0 || count > g.bidCount || (count == g.bidCount && face > g.bidFace),
            "bid must raise"
        );
        g.bidCount = count;
        g.bidFace = face;
        g.lastBidder = me;
        g.turn = 1 - me;
        g.turnDeadline = block.timestamp + TURN_TIMEOUT;
        emit BidPlaced(gameId, me, count, face);
    }

    /// @notice Call the last bid a bluff. The contract counts matching
    ///         encrypted dice under FHE and marks the single verdict bit
    ///         publicly decryptable. No die is ever decrypted.
    function callBluff(uint256 gameId) external {
        Game storage g = games[gameId];
        require(g.phase == Phase.Bidding, "not bidding");
        uint8 me = _playerIndex(g, msg.sender);
        require(me == g.turn, "not your turn");
        require(g.bidCount > 0, "no bid to call");

        euint8 total = FHE.asEuint8(0);
        euint8 one = FHE.asEuint8(1);
        euint8 zero = FHE.asEuint8(0);
        for (uint8 i = 0; i < 2 * DICE_PER_PLAYER; i++) {
            ebool matches = FHE.eq(g.dice[i], g.bidFace);
            total = FHE.add(total, FHE.select(matches, one, zero));
        }
        g.verdict = FHE.ge(total, g.bidCount);
        FHE.allowThis(g.verdict);
        FHE.makePubliclyDecryptable(g.verdict);

        g.challenger = me;
        g.phase = Phase.Resolving;
        g.turnDeadline = block.timestamp + TURN_TIMEOUT;
        emit BluffCalled(gameId, me, g.bidCount, g.bidFace);
    }

    /// @notice Publish the verdict. Permissionless: anyone may submit the
    ///         KMS-signed public decryption of the verdict bit, so a
    ///         stalled opponent cannot brick resolution.
    /// @param cleartexts ABI-encoded clear values from the relayer
    /// @param decryptionProof KMS proof returned by the relayer
    function finalizeRound(uint256 gameId, bytes calldata cleartexts, bytes calldata decryptionProof) external {
        Game storage g = games[gameId];
        require(g.phase == Phase.Resolving, "not resolving");

        bytes32[] memory handles = new bytes32[](1);
        handles[0] = ebool.unwrap(g.verdict);
        FHE.checkSignatures(handles, cleartexts, decryptionProof);
        bool bidTrue = abi.decode(cleartexts, (bool));

        uint8 winner = bidTrue ? g.lastBidder : g.challenger;
        _awardRound(gameId, g, winner, bidTrue);
    }

    /// @notice Start the next round after a verdict. The round loser opens
    ///         the bidding. Either player may call this.
    function nextRound(uint256 gameId) external {
        Game storage g = games[gameId];
        require(g.phase == Phase.RoundOver, "round not over");
        _playerIndex(g, msg.sender); // must be a player
        g.round += 1;
        _startRound(gameId, g, 1 - g.roundWinner);
    }

    /// @notice Claim the round when the player on turn stalls past the
    ///         deadline. The waiting player wins the round by forfeit.
    function claimTimeout(uint256 gameId) external {
        Game storage g = games[gameId];
        require(g.phase == Phase.Bidding, "not bidding");
        require(block.timestamp > g.turnDeadline, "deadline not reached");
        uint8 me = _playerIndex(g, msg.sender);
        require(me != g.turn, "staller cannot claim");
        emit TimeoutClaimed(gameId, me);
        _awardRound(gameId, g, me, false);
    }

    // ------------------------------------------------------------------
    // Views (public state only — dice stay ciphertext handles)
    // ------------------------------------------------------------------

    struct GameView {
        address player1;
        address player2;
        Phase phase;
        uint8 turn;
        uint8 bidCount;
        uint8 bidFace;
        uint8 lastBidder;
        uint8 score1;
        uint8 score2;
        uint8 round;
        uint8 roundWinner;
        bool lastVerdictTrue;
        uint256 turnDeadline;
    }

    function getGame(uint256 gameId) external view returns (GameView memory v) {
        Game storage g = games[gameId];
        v.player1 = g.player1;
        v.player2 = g.player2;
        v.phase = g.phase;
        v.turn = g.turn;
        v.bidCount = g.bidCount;
        v.bidFace = g.bidFace;
        v.lastBidder = g.lastBidder;
        v.score1 = g.score1;
        v.score2 = g.score2;
        v.round = g.round;
        v.roundWinner = g.roundWinner;
        v.lastVerdictTrue = g.lastVerdictTrue;
        v.turnDeadline = g.turnDeadline;
    }

    /// @notice Ciphertext handles of the caller's own dice. Handles alone
    ///         reveal nothing; decryption is ACL-gated to the dice owner.
    function getMyDiceHandles(uint256 gameId) external view returns (bytes32[3] memory handles) {
        Game storage g = games[gameId];
        uint8 me = _playerIndex(g, msg.sender);
        for (uint8 i = 0; i < DICE_PER_PLAYER; i++) {
            handles[i] = euint8.unwrap(g.dice[me * DICE_PER_PLAYER + i]);
        }
    }

    /// @notice All six dice handles (for the cheat-eval: even with every
    ///         handle, a non-owner cannot decrypt — see test suite).
    function getAllDiceHandles(uint256 gameId) external view returns (bytes32[6] memory handles) {
        Game storage g = games[gameId];
        for (uint8 i = 0; i < 2 * DICE_PER_PLAYER; i++) {
            handles[i] = euint8.unwrap(g.dice[i]);
        }
    }

    function getVerdictHandle(uint256 gameId) external view returns (bytes32) {
        return ebool.unwrap(games[gameId].verdict);
    }

    function playerIndexOf(uint256 gameId, address who) external view returns (uint8) {
        return _playerIndex(games[gameId], who);
    }

    // ------------------------------------------------------------------
    // Internals
    // ------------------------------------------------------------------

    function _playerIndex(Game storage g, address who) internal view returns (uint8) {
        if (who == g.player1) return 0;
        if (who == g.player2) return 1;
        revert("not a player");
    }

    /// @dev Uniform 1..6 from encrypted randomness. FHE.randEuint32 gives a
    ///      uniform 32-bit value; mod 6 bias is 4/2^32 (~1e-9), negligible.
    ///      Neither player nor deployer can influence or observe the roll.
    function _rollDie() internal returns (euint8) {
        euint32 r = FHE.randEuint32();
        euint32 face = FHE.add(FHE.rem(r, 6), 1);
        return FHE.asEuint8(face);
    }

    function _startRound(uint256 gameId, Game storage g, uint8 starter) internal {
        for (uint8 i = 0; i < 2 * DICE_PER_PLAYER; i++) {
            euint8 die = _rollDie();
            FHE.allowThis(die);
            FHE.allow(die, i < DICE_PER_PLAYER ? g.player1 : g.player2);
            g.dice[i] = die;
        }
        g.bidCount = 0;
        g.bidFace = 0;
        g.starter = starter;
        g.turn = starter;
        g.phase = Phase.Bidding;
        g.turnDeadline = block.timestamp + TURN_TIMEOUT;
        emit RoundStarted(gameId, g.round, starter);
    }

    function _awardRound(uint256 gameId, Game storage g, uint8 winner, bool bidTrue) internal {
        g.roundWinner = winner;
        g.lastVerdictTrue = bidTrue;
        if (winner == 0) {
            g.score1 += 1;
        } else {
            g.score2 += 1;
        }
        emit RoundResolved(gameId, g.round, bidTrue, winner);
        if (g.score1 >= ROUNDS_TO_WIN || g.score2 >= ROUNDS_TO_WIN) {
            g.phase = Phase.MatchOver;
            emit MatchOver(gameId, winner, g.score1, g.score2);
        } else {
            g.phase = Phase.RoundOver;
        }
    }
}
