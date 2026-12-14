import type { CryptoAlgorithm, CryptoPrimitive } from "./inventory.js";

/**
 * The cryptographic bill of materials: Klyro's crypto inventory
 * (src/crypto/inventory.ts) as a CycloneDX 1.6 document, one
 * `cryptographic-asset` component per algorithm. `./zuke cbom` writes it to
 * dist/cbom.cdx.json. It lists algorithms, never keys.
 *
 * Only a type import, so build.ts can load this file directly with Node's
 * type stripping and hand it the inventory.
 */

export interface CbomComponent {
  type: "cryptographic-asset";
  "bom-ref": string;
  name: string;
  cryptoProperties: {
    assetType: "algorithm";
    algorithmProperties: { primitive: CryptoPrimitive };
    oid?: string;
  };
  properties: Array<{ name: string; value: string }>;
}

export interface Cbom {
  bomFormat: "CycloneDX";
  specVersion: "1.6";
  version: 1;
  metadata: { component: { type: "application"; "bom-ref": string; name: string; version: string } };
  components: CbomComponent[];
}

/** The CBOM for `inventory`, as part of Klyro at `version` (package.json's). */
export function buildCbom(inventory: readonly CryptoAlgorithm[], version: string): Cbom {
  return {
    bomFormat: "CycloneDX",
    specVersion: "1.6",
    version: 1,
    metadata: { component: { type: "application", "bom-ref": "klyro", name: "klyro", version } },
    components: inventory.map((entry) => ({
      type: "cryptographic-asset",
      "bom-ref": `crypto/${entry.name.toLowerCase()}`,
      name: entry.name,
      cryptoProperties: {
        assetType: "algorithm",
        algorithmProperties: { primitive: entry.primitive },
        ...(entry.oid !== undefined ? { oid: entry.oid } : {}),
      },
      properties: [
        { name: "klyro:quantumSafe", value: String(entry.quantumSafe) },
        ...entry.usedIn.map((file) => ({ name: "klyro:usedIn", value: file })),
      ],
    })),
  };
}
