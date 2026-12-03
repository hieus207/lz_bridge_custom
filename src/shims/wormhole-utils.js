// Stands in for @certusone/wormhole-sdk's root lib/esm/utils inside its Solana modules (craco rewrites
// the import): the real one pulls Aptos / Injective / NEAR / ethers v5. Only what those modules use.
import { PublicKey } from "@solana/web3.js";

export const CHAIN_ID_SOLANA = 1;

// 32-byte Wormhole address of a native address: Solana base58 → key bytes, EVM hex → left-padded
export function tryNativeToUint8Array(address, chain) {
  if (chain === CHAIN_ID_SOLANA || chain === "solana") return new PublicKey(address).toBytes();
  const hex = String(address).replace(/^0x/, "").toLowerCase();
  if (!/^[0-9a-f]{40}$/.test(hex)) throw new Error(`unsupported address for chain ${chain}: ${address}`);
  return Uint8Array.from(Buffer.from(hex.padStart(64, "0"), "hex"));
}
