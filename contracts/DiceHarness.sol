// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {FHE, euint8, euint32} from "@fhevm/solidity/lib/FHE.sol";
import {ZamaEthereumConfig} from "@fhevm/solidity/config/ZamaConfig.sol";

/// @notice TEST-ONLY harness for the randomness distribution eval.
///         Exposes the exact same die-roll primitive as BluffBox._rollDie
///         so the test suite can sample 1,000 rolls efficiently.
///         Never deployed to Sepolia as part of the game.
contract DiceHarness is ZamaEthereumConfig {
    euint8[] public rolls;

    function rollMany(uint8 n) external returns (uint256 startIndex) {
        startIndex = rolls.length;
        for (uint8 i = 0; i < n; i++) {
            euint32 r = FHE.randEuint32();
            euint8 die = FHE.asEuint8(FHE.add(FHE.rem(r, 6), 1));
            FHE.allowThis(die);
            FHE.allow(die, msg.sender);
            rolls.push(die);
        }
    }

    function rollCount() external view returns (uint256) {
        return rolls.length;
    }

    function rollHandle(uint256 i) external view returns (bytes32) {
        return euint8.unwrap(rolls[i]);
    }
}
