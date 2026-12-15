/**
 * Anchors every unanchored receipt now: Merkle root → EAS attestation on Base. (The worker also
 * anchors on its own every ANCHOR_INTERVAL_S, default 6 hours, or once 500 receipts wait, but only
 * while the operator key holds a little ETH.)
 *   npm run anchor -- --register-schema   one-time: registers the anchor schema (idempotent)
 *   npm run anchor                         attests the pending root
 * Needs ANCHOR_PRIVATE_KEY (funded with a little ETH on the target chain) and DATABASE_URL.
 * ANCHOR_CHAIN_ID=84532 targets Base Sepolia.
 */
import { closeDb } from "../src/db/client";
import { anchorChainId, anchorPending, registerAnchorSchema, schemaUid } from "../src/services/anchor";

async function main() {
  const chainId = anchorChainId();
  if (process.argv.includes("--register-schema")) {
    const r = await registerAnchorSchema(chainId);
    console.log(r.tx ? `registered schema ${r.uid} in ${r.tx}` : `schema ${r.uid} already registered`);
    return;
  }
  console.log(`schema ${process.env.EAS_SCHEMA_UID ?? schemaUid()} on chain ${chainId}`);
  const r = await anchorPending(undefined, chainId);
  console.log(r ? `anchored ${r.count} receipt(s): root ${r.root}, EAS uid ${r.uid}, tx ${r.tx}` : "nothing to anchor");
}

main()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => closeDb());
