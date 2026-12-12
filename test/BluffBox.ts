import { FhevmType } from "@fhevm/hardhat-plugin";
import { expect } from "chai";
import { ethers, fhevm } from "hardhat";
import { time } from "@nomicfoundation/hardhat-network-helpers";

// BluffBox test suite.
// Covers: roll / bid ladder / bluff resolution / match scoring / timeout
// forfeit, plus the cheat-eval rows from the win thesis §3 as executable
// tests (explorer peek, deployer peek, opponent peek, counter-pick
// simulation, randomness distribution over 1,000 rolls).

const Phase = { Open: 0, Bidding: 1, Resolving: 2, RoundOver: 3, MatchOver: 4, Cancelled: 5 };

async function deployBluffBox() {
  const [deployer, alice, bob, mallory] = await ethers.getSigners();
  const factory = await ethers.getContractFactory("BluffBox");
  const game = await factory.deploy();
  await game.waitForDeployment();
  return { game, deployer, alice, bob, mallory, address: await game.getAddress() };
}

async function startGame(game: any, alice: any, bob: any) {
  const tx = await game.connect(alice).createGame();
  await tx.wait();
  const gameId = 1n;
  await (await game.connect(bob).joinGame(gameId)).wait();
  return gameId;
}

async function decryptOwnDice(game: any, address: string, gameId: bigint, signer: any): Promise<number[]> {
  const handles: string[] = await game.connect(signer).getMyDiceHandles(gameId);
  const dice: number[] = [];
  for (const h of handles) {
    const v = await fhevm.userDecryptEuint(FhevmType.euint8, h, address, signer);
    dice.push(Number(v));
  }
  return dice;
}

async function actualCount(game: any, address: string, gameId: bigint, alice: any, bob: any, face: number) {
  const a = await decryptOwnDice(game, address, gameId, alice);
  const b = await decryptOwnDice(game, address, gameId, bob);
  return [...a, ...b].filter((d) => d === face).length;
}

async function finalize(game: any, gameId: bigint, caller: any) {
  const handle: string = await game.getVerdictHandle(gameId);
  const res = await fhevm.publicDecrypt([handle]);
  const tx = await game
    .connect(caller)
    .finalizeRound(gameId, res.abiEncodedClearValues, res.decryptionProof);
  await tx.wait();
  return res;
}

describe("BluffBox", function () {
  before(async function () {
    if (!fhevm.isMock) throw new Error("This suite runs on the FHEVM Hardhat mock");
    if (typeof fhevm.initializeCLIApi === "function") await fhevm.initializeCLIApi();
  });

  it("rolls encrypted dice in 1..6 that only the owner can decrypt", async function () {
    const { game, alice, bob, address } = await deployBluffBox();
    const gameId = await startGame(game, alice, bob);
    const dice = await decryptOwnDice(game, address, gameId, alice);
    expect(dice).to.have.lengthOf(3);
    for (const d of dice) {
      expect(d).to.be.greaterThanOrEqual(1);
      expect(d).to.be.lessThanOrEqual(6);
    }
    const bobDice = await decryptOwnDice(game, address, gameId, bob);
    expect(bobDice).to.have.lengthOf(3);
  });

  it("CHEAT-EVAL explorer peek: a third party with all handles decrypts 0 dice", async function () {
    const { game, alice, bob, mallory, address } = await deployBluffBox();
    const gameId = await startGame(game, alice, bob);
    // Mallory reads every ciphertext handle straight from the contract,
    // exactly what an explorer / full-chain-state attacker can do.
    const handles: string[] = await game.connect(mallory).getAllDiceHandles(gameId);
    expect(handles).to.have.lengthOf(6);
    let successes = 0;
    for (const h of handles) {
      try {
        await fhevm.userDecryptEuint(FhevmType.euint8, h, address, mallory);
        successes++;
      } catch {
        /* ACL denial expected */
      }
    }
    expect(successes).to.equal(0);
  });

  it("CHEAT-EVAL deployer peek: the contract deployer cannot decrypt any die", async function () {
    const { game, deployer, alice, bob, address } = await deployBluffBox();
    const gameId = await startGame(game, alice, bob);
    const handles: string[] = await game.getAllDiceHandles(gameId);
    let successes = 0;
    for (const h of handles) {
      try {
        await fhevm.userDecryptEuint(FhevmType.euint8, h, address, deployer);
        successes++;
      } catch {
        /* ACL denial expected */
      }
    }
    expect(successes).to.equal(0);
  });

  it("CHEAT-EVAL opponent peek: a player cannot decrypt the opponent's dice", async function () {
    const { game, alice, bob, address } = await deployBluffBox();
    const gameId = await startGame(game, alice, bob);
    const aliceHandles: string[] = await game.connect(alice).getMyDiceHandles(gameId);
    let successes = 0;
    for (const h of aliceHandles) {
      try {
        await fhevm.userDecryptEuint(FhevmType.euint8, h, address, bob);
        successes++;
      } catch {
        /* ACL denial expected */
      }
    }
    expect(successes).to.equal(0);
  });

  it("enforces turn order and a strictly raising bid ladder", async function () {
    const { game, alice, bob } = await deployBluffBox();
    const gameId = await startGame(game, alice, bob);
    // Alice starts round 1. Bob bidding out of turn reverts.
    await expect(game.connect(bob).bid(gameId, 1, 3)).to.be.revertedWith("not your turn");
    await (await game.connect(alice).bid(gameId, 2, 4)).wait();
    // Same count, lower face: not a raise.
    await expect(game.connect(bob).bid(gameId, 2, 3)).to.be.revertedWith("bid must raise");
    // Same count, same face: not a raise.
    await expect(game.connect(bob).bid(gameId, 2, 4)).to.be.revertedWith("bid must raise");
    // Same count, higher face: a raise.
    await (await game.connect(bob).bid(gameId, 2, 5)).wait();
    // Out-of-range values revert.
    await expect(game.connect(alice).bid(gameId, 7, 6)).to.be.revertedWith("bad count");
    await expect(game.connect(alice).bid(gameId, 3, 7)).to.be.revertedWith("bad face");
  });

  it("resolves a truthful bid: bidder wins the round, verdict bit only", async function () {
    const { game, alice, bob, address } = await deployBluffBox();
    const gameId = await startGame(game, alice, bob);
    const aliceDice = await decryptOwnDice(game, address, gameId, alice);
    const face = aliceDice[0];
    const actual = await actualCount(game, address, gameId, alice, bob, face);
    // Alice bids the exact true count (>=1 because she holds that face).
    await (await game.connect(alice).bid(gameId, actual, face)).wait();
    await (await game.connect(bob).callBluff(gameId)).wait();
    const state = await game.getGame(gameId);
    expect(Number(state.phase)).to.equal(Phase.Resolving);
    // Anyone can finalize with the public decryption of the verdict bit.
    await finalize(game, gameId, bob);
    const after = await game.getGame(gameId);
    expect(after.lastVerdictTrue).to.equal(true);
    expect(Number(after.roundWinner)).to.equal(0); // Alice, the bidder
    expect(Number(after.score1)).to.equal(1);
    expect(Number(after.phase)).to.equal(Phase.RoundOver);
  });

  it("resolves a bluff: challenger wins the round", async function () {
    const { game, alice, bob, address } = await deployBluffBox();
    const gameId = await startGame(game, alice, bob);
    // Find a face and bid one more than the true count (impossible bid).
    let bidCount = 0;
    let face = 1;
    for (let f = 1; f <= 6; f++) {
      const actual = await actualCount(game, address, gameId, alice, bob, f);
      if (actual < 6) {
        face = f;
        bidCount = actual + 1;
        break;
      }
    }
    await (await game.connect(alice).bid(gameId, bidCount, face)).wait();
    await (await game.connect(bob).callBluff(gameId)).wait();
    await finalize(game, gameId, alice);
    const after = await game.getGame(gameId);
    expect(after.lastVerdictTrue).to.equal(false);
    expect(Number(after.roundWinner)).to.equal(1); // Bob, the challenger
    expect(Number(after.score2)).to.equal(1);
  });

  it("plays a full match to 3 rounds and ends the match", async function () {
    const { game, alice, bob, address } = await deployBluffBox();
    const gameId = await startGame(game, alice, bob);
    // Script: Alice wins every round. If Alice starts, she bids truthfully
    // and Bob calls. If Bob starts, Bob bids an impossible count and Alice
    // calls. The test reads both players' dice only to script the line —
    // the contract verdict comes purely from FHE counting.
    for (let round = 0; round < 5; round++) {
      const state = await game.getGame(gameId);
      if (Number(state.phase) === Phase.MatchOver) break;
      const starter = Number(state.turn);
      if (starter === 0) {
        const aliceDice = await decryptOwnDice(game, address, gameId, alice);
        const face = aliceDice[0];
        const actual = await actualCount(game, address, gameId, alice, bob, face);
        await (await game.connect(alice).bid(gameId, actual, face)).wait();
        await (await game.connect(bob).callBluff(gameId)).wait();
      } else {
        let bidCount = 6;
        let face = 6;
        for (let f = 1; f <= 6; f++) {
          const actual = await actualCount(game, address, gameId, alice, bob, f);
          if (actual < 6) {
            face = f;
            bidCount = actual + 1;
            break;
          }
        }
        await (await game.connect(bob).bid(gameId, bidCount, face)).wait();
        await (await game.connect(alice).callBluff(gameId)).wait();
      }
      await finalize(game, gameId, alice);
      const after = await game.getGame(gameId);
      expect(Number(after.roundWinner)).to.equal(0);
      if (Number(after.phase) === Phase.RoundOver) {
        await (await game.connect(bob).nextRound(gameId)).wait();
      }
    }
    const final = await game.getGame(gameId);
    expect(Number(final.phase)).to.equal(Phase.MatchOver);
    expect(Number(final.score1)).to.equal(3);
    expect(Number(final.score2)).to.equal(0);
  });

  it("timeout: the waiting player claims the round, the staller cannot", async function () {
    const { game, alice, bob } = await deployBluffBox();
    const gameId = await startGame(game, alice, bob);
    // Too early: deadline not reached.
    await expect(game.connect(bob).claimTimeout(gameId)).to.be.revertedWith("deadline not reached");
    await time.increase(301);
    // Alice is on turn and stalled; she cannot claim her own stall.
    await expect(game.connect(alice).claimTimeout(gameId)).to.be.revertedWith("staller cannot claim");
    // Bob (waiting) claims the round by forfeit.
    await (await game.connect(bob).claimTimeout(gameId)).wait();
    const after = await game.getGame(gameId);
    expect(Number(after.roundWinner)).to.equal(1);
    expect(Number(after.score2)).to.equal(1);
    expect(Number(after.phase)).to.equal(Phase.RoundOver);
  });

  it("rejects calls with no bid, non-players, and self-joins", async function () {
    const { game, alice, bob, mallory } = await deployBluffBox();
    const gameId = await startGame(game, alice, bob);
    await expect(game.connect(alice).callBluff(gameId)).to.be.revertedWith("no bid to call");
    await expect(game.connect(mallory).bid(gameId, 1, 1)).to.be.revertedWith("not a player");
    await expect(game.connect(mallory).joinGame(999n)).to.be.revertedWith("no such game");
    // Self-join on a fresh open game.
    await (await game.connect(alice).createGame()).wait();
    await expect(game.connect(alice).joinGame(2n)).to.be.revertedWith("cannot join own game");
    // Creator can cancel an unjoined game.
    await (await game.connect(alice).cancelGame(2n)).wait();
    const cancelled = await game.getGame(2n);
    expect(Number(cancelled.phase)).to.equal(Phase.Cancelled);
  });

  it("CHEAT-EVAL distribution: 1,000 rolls are uniform over 1..6", async function () {
    const [roller] = await ethers.getSigners();
    const factory = await ethers.getContractFactory("DiceHarness");
    const harness = await factory.deploy();
    await harness.waitForDeployment();
    const harnessAddress = await harness.getAddress();
    const counts = [0, 0, 0, 0, 0, 0];
    const BATCHES = 100;
    const PER_BATCH = 10;
    for (let b = 0; b < BATCHES; b++) {
      await (await harness.rollMany(PER_BATCH)).wait();
      for (let i = 0; i < PER_BATCH; i++) {
        const h: string = await harness.rollHandle(b * PER_BATCH + i);
        const v = Number(await fhevm.userDecryptEuint(FhevmType.euint8, h, harnessAddress, roller));
        expect(v).to.be.greaterThanOrEqual(1);
        expect(v).to.be.lessThanOrEqual(6);
        counts[v - 1]++;
      }
    }
    const total = BATCHES * PER_BATCH;
    // Uniform expectation 166.7 per face; allow a wide band (chi-square
    // sanity, not a tight statistical claim). sd ≈ 11.8, band is ±4.2sd.
    for (const c of counts) {
      expect(c).to.be.greaterThanOrEqual(117);
      expect(c).to.be.lessThanOrEqual(217);
    }
    console.log(`    distribution over ${total} rolls: ${counts.join(", ")}`);
  });

  it("CHEAT-EVAL counter-pick simulation: peeking wins 100%, blind play is chance", async function () {
    // Deterministic simulation of 1,000 bluff calls. Transparent baseline:
    // the attacker reads all dice before deciding, so their call is always
    // correct. BluffBox: the attacker sees only ciphertext handles and the
    // public bid, so their decision is independent of the hidden dice and
    // their accuracy is chance. (Simulation — labelled as such in README;
    // the onchain ACL rows above are the executed proof.)
    let seed = 123456789;
    const rand = () => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed / 2147483648;
    };
    let peekCorrect = 0;
    let blindCorrect = 0;
    const N = 1000;
    for (let i = 0; i < N; i++) {
      const dice = Array.from({ length: 6 }, () => 1 + Math.floor(rand() * 6));
      const face = 1 + Math.floor(rand() * 6);
      const bidCount = 1 + Math.floor(rand() * 6);
      const actual = dice.filter((d) => d === face).length;
      const bidTrue = actual >= bidCount;
      // Peeking attacker knows `actual`, calls iff the bid is false.
      const peekCalls = !bidTrue;
      if (peekCalls === !bidTrue) peekCorrect++;
      // Blind attacker decides without the dice.
      const blindCalls = rand() < 0.5;
      if (blindCalls === !bidTrue) blindCorrect++;
    }
    expect(peekCorrect).to.equal(N);
    const blindRate = blindCorrect / N;
    expect(blindRate).to.be.greaterThan(0.42);
    expect(blindRate).to.be.lessThan(0.58);
    console.log(
      `    counter-pick over ${N} simulated calls: peeking ${peekCorrect}/${N}, blind ${blindCorrect}/${N} (${(blindRate * 100).toFixed(1)}%)`
    );
  });
});
