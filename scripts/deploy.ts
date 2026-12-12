import { ethers } from "hardhat";
import * as fs from "fs";
import * as path from "path";

async function main() {
  const [deployer] = await ethers.getSigners();
  console.log("Deployer:", deployer.address);
  const balance = await ethers.provider.getBalance(deployer.address);
  console.log("Balance (ETH):", ethers.formatEther(balance));

  const factory = await ethers.getContractFactory("BluffBox");
  const game = await factory.deploy();
  const tx = game.deploymentTransaction();
  await game.waitForDeployment();
  const address = await game.getAddress();
  console.log("BluffBox deployed to:", address);
  console.log("Deploy tx:", tx?.hash);

  const out = {
    network: "sepolia",
    chainId: 11155111,
    contract: "BluffBox",
    address,
    deployTx: tx?.hash ?? null,
    deployer: deployer.address,
    deployedAt: new Date().toISOString(),
  };
  const dir = path.join(__dirname, "..", "deployments");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "sepolia.json"), JSON.stringify(out, null, 2));
  // Frontend config (public data only).
  fs.writeFileSync(
    path.join(__dirname, "..", "frontend", "config.js"),
    `window.BLUFFBOX_CONFIG = ${JSON.stringify({ address, chainId: 11155111, deployTx: tx?.hash ?? null }, null, 2)};\n`
  );
  console.log("Wrote deployments/sepolia.json and frontend/config.js");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
