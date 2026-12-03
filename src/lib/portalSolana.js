/* global BigInt */
// Wormhole Token Bridge on Solana, for the Portal page: the same instruction builders Portal's own
// frontend used (legacy @certusone SDK, only its Solana account/instruction modules — no guardian gRPC).
// Programs: core bridge worm2Zo…, token bridge wormDTU… (unchanged mainnet deployments).
import { Connection, PublicKey, Transaction, Keypair } from "@solana/web3.js";
import { getAssociatedTokenAddressSync, getMint, createAssociatedTokenAccountInstruction } from "@solana/spl-token";
import {
  createApproveAuthoritySignerInstruction, createTransferNativeInstruction, createTransferWrappedInstruction,
  createCompleteTransferNativeInstruction, createCompleteTransferWrappedInstruction, deriveWrappedMintKey, deriveWrappedMetaKey, getWrappedMeta,
} from "@certusone/wormhole-sdk/lib/esm/solana/tokenBridge";
import { deriveWormholeEmitterKey, derivePostedVaaKey, getClaim } from "@certusone/wormhole-sdk/lib/esm/solana/wormhole";
import { postVaa } from "@certusone/wormhole-sdk/lib/esm/solana/sendAndConfirmPostVaa";
import { parseTokenTransferVaa } from "../shims/wormhole-vaa";   // the SDK's vaa module drags ethers v5 + Aptos/NEAR in

export const SOL_CORE = "worm2ZoG2kUd4vFXhvjh93UUH596ayRfgQ2MgjNMTth";
export const SOL_TOKEN_BRIDGE = "wormDTUJ6AWPNvk59vGQbDvGJmqbDTdgWgAqcLBCgUb";
export const SOL_WH_CHAIN = 1;
const RPCS = ["https://solana-rpc.publicnode.com", "https://api.mainnet-beta.solana.com"];

export const solConnection = (i = 0) => new Connection(RPCS[i] || RPCS[0], "confirmed");
export const solEmitterHex = () => deriveWormholeEmitterKey(SOL_TOKEN_BRIDGE).toBuffer().toString("hex");
export const isSolAddress = (v) => { try { return !!new PublicKey(v); } catch { return false; } };
export const toHex32 = (pk) => "0x" + new PublicKey(pk).toBuffer().toString("hex");

// A mint on Solana: decimals, and if it is a Portal-wrapped mint, where it comes from
export async function solTokenInfo(connection, mint) {
  const [m, metaInfo] = await Promise.all([getMint(connection, new PublicKey(mint)), connection.getAccountInfo(deriveWrappedMetaKey(SOL_TOKEN_BRIDGE, mint))]);
  let wrapped = null;
  if (metaInfo) {           // the wrapped-meta PDA exists only for Portal-wrapped mints; a null account = native SPL, an RPC error throws
    const meta = await getWrappedMeta(connection, SOL_TOKEN_BRIDGE, mint);
    wrapped = { chain: Number(meta.chain), tokenAddress: "0x" + Buffer.from(meta.tokenAddress).toString("hex"), originalDecimals: Number(meta.originalDecimals) };
  }
  return { decimals: m.decimals, wrapped };
}

// Portal-wrapped mint on Solana for a foreign token (PDA), and whether it has been created (attested)
export async function solWrappedMint(connection, originChain, originAddress32) {
  const mint = deriveWrappedMintKey(SOL_TOKEN_BRIDGE, originChain, Buffer.from(originAddress32.replace(/^0x/, ""), "hex"));
  const info = await connection.getAccountInfo(mint);
  return { mint: mint.toBase58(), exists: !!info };
}

export const solAta = (mint, owner) => getAssociatedTokenAddressSync(new PublicKey(mint), new PublicKey(owner), true).toBase58();
export async function solAtaState(connection, mint, owner) {
  const ata = solAta(mint, owner);
  const bal = await connection.getTokenAccountBalance(new PublicKey(ata)).catch(() => null);
  return { ata, exists: !!bal, amount: bal ? BigInt(bal.value.amount) : 0n, uiAmount: bal?.value.uiAmountString || "0" };
}

// `onSent(signature)` fires as soon as the tx is broadcast, before confirmation (the caller records it: a
// confirmation timeout must never look like "nothing was sent")
async function signSend(connection, wallet, tx, extraSigners = [], onSent) {
  tx.feePayer = new PublicKey(wallet.publicKey.toString());
  const bh = await connection.getLatestBlockhash("confirmed");
  tx.recentBlockhash = bh.blockhash;
  if (extraSigners.length) tx.partialSign(...extraSigners);
  const signed = await wallet.signTransaction(tx);
  const sig = await connection.sendRawTransaction(signed.serialize(), { skipPreflight: false });
  onSent?.(sig);
  const conf = await connection.confirmTransaction({ signature: sig, blockhash: bh.blockhash, lastValidBlockHeight: bh.lastValidBlockHeight }, "confirmed");
  if (conf.value.err) throw new Error(`Solana tx failed: ${JSON.stringify(conf.value.err)} ${sig}`);
  return sig;
}

export async function solCreateAta(connection, wallet, mint, owner) {
  const ata = new PublicKey(solAta(mint, owner));
  const tx = new Transaction().add(createAssociatedTokenAccountInstruction(new PublicKey(wallet.publicKey.toString()), ata, new PublicKey(owner), new PublicKey(mint)));
  return signSend(connection, wallet, tx);
}

// Lock (native SPL) or burn (wrapped) `amount` base units of `mint` for `targetChain` / `targetAddress32`
export async function solTransfer({ connection, wallet, mint, amount, targetChain, targetAddress32, wrapped, onSent }) {
  const payer = new PublicKey(wallet.publicKey.toString());
  const from = new PublicKey(solAta(mint, payer));
  const message = Keypair.generate();
  const nonce = Math.floor(Math.random() * 2 ** 32);
  const target = Buffer.from(targetAddress32.replace(/^0x/, ""), "hex");
  const approve = createApproveAuthoritySignerInstruction(SOL_TOKEN_BRIDGE, from, payer, amount);
  const transfer = wrapped
    ? createTransferWrappedInstruction(SOL_TOKEN_BRIDGE, SOL_CORE, payer, message.publicKey, from, payer, wrapped.chain,
      Buffer.from(wrapped.tokenAddress.replace(/^0x/, ""), "hex"), nonce, amount, 0n, target, targetChain)
    : createTransferNativeInstruction(SOL_TOKEN_BRIDGE, SOL_CORE, payer, message.publicKey, from, new PublicKey(mint), nonce, amount, 0n, target, targetChain);
  const sig = await signSend(connection, wallet, new Transaction().add(approve, transfer), [message], onSent);
  return { signature: sig, sequence: await solSequence(connection, sig).catch(() => null) };
}

// Wormhole sequence of the message a Solana tx published ("Program log: Sequence: N")
export async function solSequence(connection, signature) {
  for (let i = 0; i < 10; i++) {
    const tx = await connection.getTransaction(signature, { commitment: "confirmed", maxSupportedTransactionVersion: 0 });
    const line = tx?.meta?.logMessages?.find((l) => /Sequence: \d+/.test(l));
    if (line) return line.match(/Sequence: (\d+)/)[1];
    await new Promise((r) => setTimeout(r, 2000));
  }
  throw new Error("no Wormhole sequence in the Solana tx logs");
}

// the claim PDA exists only once redeemed; the SDK's getClaim throws on a missing account
export const solTransferDone = (connection, parsed) => getClaim(connection, SOL_TOKEN_BRIDGE, parsed.emitterAddress, parsed.emitterChain, parsed.sequence).catch(() => false);
export const parseTransferVaa = (vaa) => parseTokenTransferVaa(Buffer.from(vaa));

// Redeem a signed VAA on Solana: verify signatures (2–3 txs) + post VAA + complete transfer. `say` logs progress.
export async function solRedeem({ connection, wallet, vaa, say }) {
  const buf = Buffer.from(vaa);
  const parsed = parseTokenTransferVaa(buf);
  if (parsed.toChain !== SOL_WH_CHAIN) throw new Error(`VAA is for Wormhole chain ${parsed.toChain}, not Solana`);
  const payer = wallet.publicKey.toString();
  if (await solTransferDone(connection, parsed)) return { already: true, to: new PublicKey(parsed.to).toBase58() };
  const toAta = new PublicKey(parsed.to);
  if (!(await connection.getAccountInfo(toAta))) throw new Error(`recipient token account ${toAta.toBase58()} does not exist (create it, then redeem again)`);
  if (await connection.getAccountInfo(derivePostedVaaKey(SOL_CORE, parsed.hash))) {
    say?.("VAA already posted on Solana (earlier attempt); completing the transfer…");
  } else {
    say?.("posting the VAA on Solana (sign the signature-verification txs, then the post)…");
    const signTx = (tx) => wallet.signTransaction(tx);
    await postVaa(connection, signTx, SOL_CORE, payer, buf, { commitment: "confirmed" }, false);
    say?.("VAA posted; completing the transfer…");
  }
  const ix = parsed.tokenChain === SOL_WH_CHAIN
    ? createCompleteTransferNativeInstruction(SOL_TOKEN_BRIDGE, SOL_CORE, payer, parsed)
    : createCompleteTransferWrappedInstruction(SOL_TOKEN_BRIDGE, SOL_CORE, payer, parsed);
  const sig = await signSend(connection, wallet, new Transaction().add(ix));
  return { signature: sig, to: toAta.toBase58() };
}
