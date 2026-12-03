/* global BigInt */
// Stands in for @certusone/wormhole-sdk's lib/esm/vaa inside the SDK's Solana modules (craco rewrites
// the import). The real module imports ethers v5 and the SDK's root utils (Aptos, Injective, NEAR…),
// none of which this site has or needs; the Token Bridge page only parses transfer VAAs.
import { ethers } from "ethers";

export const isBytes = (v) => v instanceof Uint8Array || Buffer.isBuffer(v);
const keccak = (b) => Buffer.from(ethers.getBytes(ethers.keccak256(b)));
const u256 = (b) => BigInt("0x" + Buffer.from(b).toString("hex"));

// version(1) guardianSet(4) nSigs(1) sigs(66 each) | timestamp(4) nonce(4) emitterChain(2) emitter(32) sequence(8) consistency(1) payload
export function parseVaa(vaa) {
  const signedVaa = Buffer.isBuffer(vaa) ? vaa : Buffer.from(vaa);
  const numSigners = signedVaa[5];
  const guardianSignatures = [];
  for (let i = 0; i < numSigners; ++i) {
    const start = 6 + i * 66;
    guardianSignatures.push({ index: signedVaa[start], signature: signedVaa.subarray(start + 1, start + 66) });
  }
  const body = signedVaa.subarray(6 + 66 * numSigners);
  return {
    version: signedVaa[0],
    guardianSetIndex: signedVaa.readUInt32BE(1),
    guardianSignatures,
    timestamp: body.readUInt32BE(0),
    nonce: body.readUInt32BE(4),
    emitterChain: body.readUInt16BE(8),
    emitterAddress: body.subarray(10, 42),
    sequence: body.readBigUInt64BE(42),
    consistencyLevel: body[50],
    payload: body.subarray(51),
    hash: keccak(body),
  };
}

// Token Bridge payload 1 (Transfer) / 3 (TransferWithPayload)
export function parseTokenTransferPayload(payload) {
  const payloadType = payload[0];
  if (payloadType !== 1 && payloadType !== 3) throw new Error(`not a token transfer payload (type ${payloadType})`);
  return {
    payloadType,
    amount: u256(payload.subarray(1, 33)),
    tokenAddress: payload.subarray(33, 65),
    tokenChain: payload.readUInt16BE(65),
    to: payload.subarray(67, 99),
    toChain: payload.readUInt16BE(99),
    fee: payloadType === 1 ? u256(payload.subarray(101, 133)) : null,
    fromAddress: payloadType === 3 ? payload.subarray(101, 133) : null,
    tokenTransferPayload: payload.subarray(133),
  };
}

export function parseTokenTransferVaa(vaa) {
  const parsed = parseVaa(vaa);
  return { ...parsed, ...parseTokenTransferPayload(parsed.payload) };
}

const unsupported = (what) => () => { throw new Error(`${what}: not supported by this site's Wormhole shim`); };
export const parseAttestMetaVaa = unsupported("parseAttestMetaVaa");
export const parseGovernanceVaa = unsupported("parseGovernanceVaa");
export const parseNftTransferVaa = unsupported("parseNftTransferVaa");
export const parseNftBridgeRegisterChainVaa = unsupported("parseNftBridgeRegisterChainVaa");
export const parseNftBridgeUpgradeContractVaa = unsupported("parseNftBridgeUpgradeContractVaa");
export const parseTokenBridgeRegisterChainVaa = unsupported("parseTokenBridgeRegisterChainVaa");
export const parseTokenBridgeUpgradeContractVaa = unsupported("parseTokenBridgeUpgradeContractVaa");
