import { ethers, fhevm } from "hardhat";
import { FhevmType } from "@fhevm/hardhat-plugin";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { spawn } from "child_process";

// Dec 13 2026: Node/undici fetch to relayer.testnet.zama.org dies through the
// VM egress proxy (UND_ERR_SOCKET / HEADERS_TIMEOUT, 15+ attempts over 4
// sessions) while curl to the same host answers in ~3s. Route global fetch
// through curl so the relayer SDK's POST/GET polling uses the working
// transport. Keys never leave this process; only SDK payloads go to Zama.
function installCurlFetch() {
  const origFetch = globalThis.fetch;
  (globalThis as any).fetch = async (input: any, init: any = {}) => {
    const url = typeof input === "string" ? input : input.url;
    if (!/^https?:\/\//.test(url)) return origFetch(input, init);
    const method = (init.method || input.method || "GET").toUpperCase();
    const headers: [string, string][] = [];
    const h = init.headers;
    if (h) {
      if (typeof h.forEach === "function") h.forEach((v: string, k: string) => headers.push([k, v]));
      else if (Array.isArray(h)) for (const [k, v] of h) headers.push([k, v]);
      else for (const [k, v] of Object.entries(h)) headers.push([k, String(v)]);
    }
    let body: Buffer | undefined;
    if (init.body !== undefined && init.body !== null) {
      body = Buffer.isBuffer(init.body) ? init.body
        : init.body instanceof Uint8Array ? Buffer.from(init.body)
        : Buffer.from(String(init.body));
    }
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "curlfetch-"));
    const hdrFile = path.join(dir, "headers.txt");
    const bodyFile = path.join(dir, "body.bin");
    const args = ["-sS", "-L", "--max-redirs", "5", "--max-time", "180",
      "-D", hdrFile, "-o", bodyFile, "-X", method];
    for (const [k, v] of headers) args.push("-H", `${k}: ${v}`);
    if (body) args.push("--data-binary", "@-");
    args.push(url);
    const started = Date.now();
    const { code, stderr } = await new Promise<{ code: number; stderr: string }>((resolve, reject) => {
      const p = spawn("curl", args);
      let err = "";
      p.stderr.on("data", (d) => (err += d));
      p.on("error", reject);
      p.on("close", (c) => resolve({ code: c ?? -1, stderr: err }));
      if (body) p.stdin.end(body); else p.stdin.end();
    });
    const rawHeaders = fs.existsSync(hdrFile) ? fs.readFileSync(hdrFile, "utf8") : "";
    const blocks = rawHeaders.split(/\r\n\r\n|\n\n/).filter((b) => /^HTTP\//.test(b.trim()));
    // Last block is the final response (earlier ones: proxy CONNECT, redirects).
    const last = blocks[blocks.length - 1] || "";
    const lines = last.split(/\r?\n/);
    const m = lines[0]?.match(/^HTTP\/[\d.]+ (\d{3})\s*(.*)$/);
    if (!m) {
      fs.rmSync(dir, { recursive: true, force: true });
      throw new Error(`curl fetch failed (${method} ${url}) exit=${code} ${stderr.trim()}`);
    }
    const status = Number(m[1]);
    const respHeaders = new Headers();
    for (const line of lines.slice(1)) {
      const i = line.indexOf(":");
      if (i > 0) {
        const k = line.slice(0, i).trim().toLowerCase();
        if (k === "set-cookie" || k === "content-encoding" || k === "transfer-encoding") continue;
        try { respHeaders.append(k, line.slice(i + 1).trim()); } catch {}
      }
    }
    const respBody = fs.existsSync(bodyFile) ? fs.readFileSync(bodyFile) : Buffer.alloc(0);
    fs.rmSync(dir, { recursive: true, force: true });
    console.log(`curl-fetch ${method} ${url} -> ${status} (${respBody.length}B, ${Date.now() - started}ms)`);
    return new Response([204, 205, 304].includes(status) ? null : respBody, {
      status, statusText: m[2] || "", headers: respHeaders,
    });
  };
}
installCurlFetch();

// Resumes an already-created+joined BluffBox game on Sepolia (default game 4,
// created Dec 13 2026 sweep; relayer decrypt died on egress after join).
// Usage: GAME_ID=4 npx hardhat run scripts/resume-round.ts --network sepolia

async function decryptDice(game: any, address: string, gameId: bigint, signer: any) {
  const handles: string[] = await game.connect(signer).getMyDiceHandles(gameId);
  const dice: number[] = [];
  for (const h of handles) {
    let lastErr: any;
    for (let attempt = 1; attempt <= 12; attempt++) {
      try {
        dice.push(Number(await fhevm.userDecryptEuint(FhevmType.euint8, h, address, signer)));
        lastErr = undefined;
        break;
      } catch (e: any) {
        lastErr = e;
        console.log(`userDecrypt attempt ${attempt}/12 failed (${e?.cause?.code || e?.message || e}); retrying in 15s`);
        await new Promise((r) => setTimeout(r, 15000));
      }
    }
    if (lastErr) throw lastErr;
  }
  return dice;
}

async function main() {
  await fhevm.initializeCLIApi();
  const dep = JSON.parse(
    fs.readFileSync(path.join(__dirname, "..", "deployments", "sepolia.json"), "utf8")
  );
  const gameId = BigInt(process.env.GAME_ID || "4");
  const [alice, bob] = await ethers.getSigners();
  const game = await ethers.getContractAt("BluffBox", dep.address);
  console.log("Contract:", dep.address, "| Game id:", gameId.toString());
  console.log("Alice:", alice.address, "| Bob:", bob.address);

  const aliceDice = await decryptDice(game, dep.address, gameId, alice);
  const bobDice = await decryptDice(game, dep.address, gameId, bob);
  console.log("Alice decrypted own dice:", aliceDice.join(","));
  console.log("Bob decrypted own dice:", bobDice.join(","));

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
  let res: any; let pubErr: any;
  for (let attempt = 1; attempt <= 12; attempt++) {
    try { res = await fhevm.publicDecrypt([handle]); pubErr = undefined; break; }
    catch (e: any) { pubErr = e; console.log(`publicDecrypt attempt ${attempt}/12 failed; retrying in 15s`); await new Promise((r) => setTimeout(r, 15000)); }
  }
  if (pubErr) throw pubErr;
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
