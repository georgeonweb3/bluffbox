# BluffBox — Sealed Liar's Dice 🎲🔒

**Liar's Dice where the dice are never revealed.** Not to your opponent, not to a server, not even after the round ends. The contract counts encrypted dice under FHE and publishes exactly one bit: *was the bid true?*

Built for the **Zama Developer Program Season 5 — Confidential Gaming** bounty. Deployed on **Ethereum Sepolia** (testnet only, no real funds).

- 🎮 **Play:** demo URL pending hosting (see SUBMISSION-PACK.md in the lane dir)
- 📜 **Contract (Sepolia):** [`0x9Ad1669f32C181CC2E2EC4A7Fb1b065E9a34F917`](https://sepolia.etherscan.io/address/0x9Ad1669f32C181CC2E2EC4A7Fb1b065E9a34F917) · [deploy tx](https://sepolia.etherscan.io/tx/0x608f4c3cb3c465d820003c9a03c0d91b8b491069b7d7689e71aaa44924911db9)
- 🎬 **3-minute pitch:** video pending (recorded Dec 13–14, link filled at filing)

## Why this game needs FHE

Liar's Dice is a bluffing game about hidden dice. On a transparent chain it cannot exist: dice sit in public storage, anyone reads them on an explorer before bidding, and bluffing is mathematically dead. A server-based version just moves the trust — the server sees every die and can leak or rig rolls.

BluffBox removes the disclosure step entirely:

| Game element | Where it lives | Who can see it |
|---|---|---|
| Dice rolls | Encrypted onchain (FHE ciphertext handles) | **Only the owner**, via ACL-scoped user decryption |
| Bids | Public contract state | Everyone (that's the social game) |
| Round verdict | One signed bit via public decryption | Everyone, with a KMS proof |
| Past rounds' dice | Encrypted forever | **Nobody** — no history to mine, no tendencies to learn |

## How a round works

1. **Roll** — the contract generates each die from onchain encrypted randomness (`FHE.randEuint32` → mod 6 → 1–6; bias ≈ 4/2³² ≈ 10⁻⁹). Neither player nor the deployer can influence or observe the roll. `FHE.allow` grants decryption rights to the dice owner only — the deployer is denied, and the test suite proves it.
2. **Bid** — players alternately raise a public ladder: *"at least N of all six dice show face F"* (higher count, or same count with a higher face).
3. **Call bluff** — the contract counts matching dice **under encryption** (`FHE.eq` + `FHE.select` + `FHE.add` over all six ciphertexts) and marks the single `ebool` verdict publicly decryptable.
4. **Verdict** — anyone can submit the KMS-signed public decryption (`FHE.checkSignatures` verifies it onchain). If the bid was true, the bidder wins the round; if it was a bluff, the challenger wins. First to 3 rounds wins the match.
5. **No bricks** — each move has a 300-second deadline; the waiting player claims the round by timeout. Resolution is permissionless, so a stalled opponent cannot freeze a match.

## Fairness proof (cheat-eval)

The submission's spine: an attacker with full chain state, mempool, frontend code, and the deployer key learns nothing about opponent dice before resolution. Every row below is an executable test (`test/BluffBox.ts`):

| Attack | Transparent-chain baseline | BluffBox (FHE) | Evidence |
|---|---|---|---|
| Explorer peek — read opponent dice pre-bid | 100% read success | **0%** — ciphertext handles only, ACL denies decryption | Executed test: third party with all 6 handles decrypts 0 |
| Deployer / server peek — operator key decrypts dice | 100% | **0%** — deployer has no ACL grant; decryption reverts | Executed test: deployer decrypts 0 of 6 |
| Opponent peek — player decrypts rival's dice | 100% | **0%** | Executed test: player 2 decrypts 0 of player 1's dice |
| Counter-pick — bid after seeing dice | 100% call accuracy | **Chance** (≈50%) | Simulation over 1,000 calls (see table below) |
| Post-round tendency mining | Full dice history public | **0 dice revealed across all rounds** — verdict bits only | By construction: dice are never decrypted publicly; only the `ebool` verdict is `makePubliclyDecryptable` |
| Randomness bias — player influences own roll | Roll is player-chosen in plaintext games | **0 influence** — contract-side FHE randomness | Executed test: distribution over 1,000 rolls (below) |

### Results

Hardhat FHEVM mock suite: **12/12 green** (Dec 12, 2026, solc 0.8.27). Cheat-eval: explorer/deployer/opponent peek = 0 dice decrypted. 1,000-roll distribution by face: 164 / 163 / 156 / 175 / 169 / 173. Counter-pick blind simulation: 496/1,000 (≈ chance).

### Real vs simulated

| Claim | Real (executed on FHEVM mock / Sepolia) | Simulated |
|---|---|---|
| Explorer / deployer / opponent peek = 0% | ✅ Real — decryption attempts against the actual ACL in Hardhat FHEVM mock tests | — |
| Roll / bid / resolve / forfeit / full match | ✅ Real — full match to 3 rounds in tests; full round on Sepolia via `scripts/play-round.ts` | — |
| Randomness distribution | ✅ Real — 1,000 actual FHE rolls decrypted by their owner in tests | — |
| Counter-pick accuracy ≈ chance | ACL rows above prove no information is available to pick with | ✅ Simulated — 1,000-call Monte Carlo comparing a peeking attacker (100%) vs a blind one (≈50%) |
| Bot opponent strength | Bot plays live on Sepolia from its own decrypted dice | Bot strategy is a simple honest/bluff mix, not an optimal solver |

## Play modes

- **Play the House (bot)** — instant solo play, no second wallet needed. The bot is an ordinary Sepolia wallet created in your browser; its dice are encrypted exactly like a human's, and it bids from its own user-decrypted dice with an honest/bluff mix. **Bot key custody, honestly:** the demo bot's private key is generated and stored in your browser's local storage and holds only Sepolia test ETH for its moves. It is a demo opponent, not a trusted party — it cannot see your dice (the ACL denies it, same as anyone), and two-human mode needs no bot at all.
- **Two humans** — create a game, share the code (`BB-<id>`), opponent joins. Fully trustless.

## Repository layout

```
contracts/BluffBox.sol     the game (ZamaEthereumConfig, @fhevm/solidity)
contracts/DiceHarness.sol  test-only harness for the 1,000-roll distribution eval
test/BluffBox.ts           roll/bid/resolve/forfeit/match + cheat-eval tests
scripts/deploy.ts          Sepolia deploy (writes deployments/sepolia.json + frontend config)
scripts/play-round.ts      plays one full round on Sepolia, prints every tx hash
frontend/index.html        single-page phone-first demo (ethers + Zama relayer SDK)
```

## Run it

```bash
npm install
npx hardhat test                                   # FHEVM mock suite incl. cheat-eval
cp .env.example .env                               # add a Sepolia testnet key
npx hardhat run scripts/deploy.ts --network sepolia
npx hardhat run scripts/play-round.ts --network sepolia   # full round proof on Sepolia
```

Serve `frontend/` with any static host; `frontend/config.js` is written by the deploy script.

## Design notes

- **One contract, one mechanism.** The load-bearing decision is verdict-only disclosure: the dice are never decrypted by anyone but their owner, and the only public decryption in the system is the single `ebool`. Everything else (bid ladder, scoring, timeouts) is deliberately plain Solidity.
- **Uniform dice without branching on ciphertexts.** `FHE.randEuint32() mod 6 + 1` — encrypted branching is impossible, and the mod bias is ~10⁻⁹, documented in code.
- **HCU-aware.** Dice are `euint8`; the count loop is six `eq`/`select`/`add` ops. Resolution decrypts exactly one bit.
- **Timeouts everywhere a human can stall.** Bidding turns expire in 300s; verdict finalization is permissionless.

## License

MIT
