import { ethers, fhevm } from "hardhat";
import { FhevmType } from "@fhevm/hardhat-plugin";
import * as fs from "fs";
import * as path from "path";

// Plays one full round on Sepolia with two testnet wallets and prints every
// tx hash — the kill-switch proof that a full round resolves on Sepolia.
// Needs PRIVATE_KEY + PRIVATE_KEY_2 in .env (testnet only).

async function decryptDice(game: any, address: string, gameId: bigint, signer: any) {
  const handles: string[] = await game.connect(signer).getMyDiceHandles(gameId);
  const dice: number[] = [];
  for (const h of handles) {
    dice.push(Number(await fhevm.userDecryptEuint(FhevmType.euint8, h, address, signer)));
  }
  return dice;
}

async function main() {
  await fhevm.initializeCLIApi();
  const dep = JSON.parse(
    fs.readFileSync(path.join(__dirname, "..", "deployments", "sepolia.json"), "utf8")
  );
  const [alice, bob] = await ethers.getSigners();
  const game = await ethers.getContractAt("BluffBox", dep.address);
  console.log("Contract:", dep.address);
  console.log("Alice:", alice.address, "| Bob:", bob.address);

  const createTx = await game.connect(alice).createGame();
  const createRc = await createTx.wait();
  console.log("createGame tx:", createTx.hash);
  // Game id is nextGameId-1; read it from the event.
  let gameId = 0n;
  for (const log of createRc!.logs) {
    try {
      const parsed = game.interface.parseLog(log);
      if (parsed?.name === "GameCreated") gameId = parsed.args.gameId;
    } catch {}
  }
  console.log("Game id:", gameId.toString());

  const joinTx = await game.connect(bob).joinGame(gameId);
  await joinTx.wait();
  console.log("joinGame (rolls dice) tx:", joinTx.hash);

  const aliceDice = await decryptDice(game, dep.address, gameId, alice);
  const bobDice = await decryptDice(game, dep.address, gameId, bob);
  console.log("Alice decrypted own dice:", aliceDice.join(","));
  console.log("Bob decrypted own dice:", bobDice.join(","));

  // Alice bids truthfully on her first die's face; Bob calls; verdict: true.
  const face = aliceDice[0];
  const actual = [...aliceDice, ...bobDice].filter((d) => d === face).length;
  const bidTx = await game.connect(alice).bid(gameId, actual, face);
  await bidTx.wait();
  console.log(`bid ${actual}x${face} tx:`, bidTx.hash);

  const callTx = await game.connect(bob).callBluff(gameId);
  await callTx.wait();
  console.log("callBluff tx:", callTx.hash);

  const handle: string = await game.getVerdictHandle(gameId);
  console.log("Verdict handle:", handle);
  const res = await fhevm.publicDecrypt([handle]);
  console.log("Public decryption clear value:", res.clearValues[handle]);

  const finTx = await game
    .connect(alice)
    .finalizeRound(gameId, res.abiEncodedClearValues, res.decryptionProof);
  await finTx.wait();
  console.log("finalizeRound tx:", finTx.hash);

  const state = await game.getGame(gameId);
  console.log(
    `Round resolved: bidTrue=${state.lastVerdictTrue} winner=player${Number(state.roundWinner) + 1} score=${state.score1}-${state.score2}`
  );
  console.log("FULL ROUND ON SEPOLIA: OK");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
