import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import {
  PAYEE_CHECK_URL,
  buildAuthorization,
  buildPayeeCheckRequest,
  checkPayee,
  decodePaymentRequired,
  isEvmWallet,
  readPayeeAnswer,
  settlementExplorerUrl
} from "../x402-buyer.mjs";

const WALLET = "0x0000000000000000000000000000000000000001";
const PAYER = "0x1111111111111111111111111111111111111111";
const NOW = 1_700_000_000;
const NONCE = "0x" + "11".repeat(32);
const SIGNATURE = "0x" + "ab".repeat(65);

const REQUIREMENT = {
  asset: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
  extra: {
    name: "USD Coin",
    version: "2",
    termsUrl: "https://proofrail.me/terms"
  },
  payTo: "0xcf8d392d55fde30a0241555ceff502cd4d43529e",
  amount: "10000",
  scheme: "exact",
  network: "eip155:8453",
  maxTimeoutSeconds: 60
};

const RESOURCE = {
  url: PAYEE_CHECK_URL,
  mimeType: "application/json",
  description: "Whether a current public Proof Rail EVM wallet record exists.",
  serviceName: "Proof Rail"
};

function paymentRequiredHeader(doc) {
  return Buffer.from(JSON.stringify(doc)).toString("base64");
}

function response({ status, headers = {}, body = "" }) {
  const headerMap = new Map(
    Object.entries(headers).map(([name, value]) => [name.toLowerCase(), value])
  );

  return {
    status,
    headers: {
      get(name) {
        return headerMap.get(String(name).toLowerCase()) ?? null;
      }
    },
    async text() {
      return body;
    }
  };
}

function scriptedFetch(responses) {
  const calls = [];
  let index = 0;

  return {
    calls,
    async fetchImpl(url, init) {
      calls.push({ url, init });
      const next = responses[index];
      index += 1;
      if (!next) throw new Error("unexpected fetch");
      return next;
    }
  };
}

function payeeDoc(extra = {}) {
  return {
    x402Version: 2,
    accepts: [REQUIREMENT],
    resource: RESOURCE,
    ...extra
  };
}

describe("payee check request", () => {
  it("posts the wallet and chain to the Proof Rail payee check", () => {
    const request = buildPayeeCheckRequest(WALLET);

    assert.equal(request.url, PAYEE_CHECK_URL);
    assert.equal(request.method, "POST");
    assert.deepEqual(request.headers, { "content-type": "application/json" });
    assert.deepEqual(JSON.parse(request.body), { wallet: WALLET, chain: "evm" });
  });

  it("accepts a checksummed address and rejects anything else", () => {
    assert.equal(isEvmWallet("0x" + "Ab".repeat(20)), true);
    assert.equal(isEvmWallet("0x1234"), false);
    assert.equal(isEvmWallet(""), false);
    assert.equal(isEvmWallet(undefined), false);
  });
});

describe("payment terms", () => {
  it("builds a deterministic exact USDC authorization", () => {
    const { requirement, chainId } = decodePaymentRequired(
      paymentRequiredHeader(payeeDoc())
    );
    const authorization = buildAuthorization({
      from: PAYER,
      requirement,
      now: NOW,
      nonce: NONCE
    });

    assert.equal(chainId, 8453);
    assert.equal(authorization.from, PAYER);
    assert.equal(authorization.to, REQUIREMENT.payTo);
    assert.equal(authorization.value, "10000");
    assert.equal(authorization.validAfter, String(NOW - 60));
    assert.equal(authorization.validBefore, String(NOW + 60));
    assert.equal(authorization.nonce, NONCE);
  });

  it("refuses a scheme other than exact and a network other than eip155", () => {
    const wrongScheme = payeeDoc();
    wrongScheme.accepts = [{ ...REQUIREMENT, scheme: "upto" }];
    assert.throws(
      () => decodePaymentRequired(paymentRequiredHeader(wrongScheme)),
      /refusing scheme upto/
    );

    const wrongNetwork = payeeDoc();
    wrongNetwork.accepts = [{ ...REQUIREMENT, network: "solana" }];
    assert.throws(
      () => decodePaymentRequired(paymentRequiredHeader(wrongNetwork)),
      /refusing network solana/
    );
  });

  it("points a Base settlement at the matching explorer", () => {
    const tx = "0x" + "cd".repeat(32);
    assert.equal(
      settlementExplorerUrl("eip155:8453", tx),
      "https://basescan.org/tx/" + tx
    );
    assert.equal(
      settlementExplorerUrl("eip155:84532", tx),
      "https://sepolia.basescan.org/tx/" + tx
    );
    assert.equal(settlementExplorerUrl("eip155:1", tx), null);
    assert.equal(settlementExplorerUrl("eip155:8453", ""), null);
  });
});

describe("paid payee answer", () => {
  it("treats on_record false as a finished not on record answer", async () => {
    const notOnRecord = {
      chain: "evm",
      schema: "proof_rail.payee_check.v1",
      status: null,
      wallet: WALLET,
      on_record: false,
      receipt_id: "PRC-example"
    };
    const settlement = { success: true, transaction: "0x" + "cd".repeat(32), network: "eip155:8453" };
    const extensions = { bazaar: { info: { input: { method: "POST" } } } };
    const fetched = scriptedFetch([
      response({
        status: 402,
        headers: {
          "payment-required": paymentRequiredHeader(payeeDoc({ extensions }))
        }
      }),
      response({
        status: 200,
        headers: {
          "payment-response": Buffer.from(JSON.stringify(settlement)).toString("base64")
        },
        body: JSON.stringify(notOnRecord)
      })
    ]);
    const lines = [];
    const result = await checkPayee(WALLET, {
      fetchImpl: fetched.fetchImpl,
      payer: PAYER,
      now: NOW,
      nonce: NONCE,
      signTypedData: async (typedData) => {
        assert.equal(typedData.primaryType, "TransferWithAuthorization");
        assert.equal(typedData.domain.name, "USD Coin");
        assert.equal(typedData.domain.version, "2");
        assert.equal(typedData.domain.chainId, 8453);
        assert.equal(typedData.domain.verifyingContract, REQUIREMENT.asset);
        assert.equal(typedData.message.to, REQUIREMENT.payTo);
        assert.equal(typedData.message.value, 10000n);
        assert.equal(typedData.message.nonce, NONCE);
        return SIGNATURE;
      },
      log: (...args) => lines.push(args)
    });

    assert.equal(fetched.calls.length, 2);
    assert.deepEqual(fetched.calls[0], {
      url: PAYEE_CHECK_URL,
      init: {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ wallet: WALLET, chain: "evm" })
      }
    });

    const paidHeaders = fetched.calls[1].init.headers;
    const paidPayload = JSON.parse(
      Buffer.from(paidHeaders["payment-signature"], "base64").toString("utf8")
    );
    assert.equal(fetched.calls[1].url, PAYEE_CHECK_URL);
    assert.equal(fetched.calls[1].init.method, "POST");
    assert.equal(fetched.calls[1].init.body, fetched.calls[0].init.body);
    assert.equal(paidPayload.x402Version, 2);
    assert.deepEqual(paidPayload.resource, RESOURCE);
    assert.equal(paidPayload.accepted.scheme, "exact");
    assert.equal(paidPayload.accepted.network, "eip155:8453");
    assert.equal(paidPayload.accepted.amount, "10000");
    assert.equal(paidPayload.payload.signature, SIGNATURE);
    assert.equal(paidPayload.payload.authorization.to, REQUIREMENT.payTo);
    assert.equal(paidPayload.payload.authorization.value, "10000");
    assert.deepEqual(paidPayload.extensions, extensions);

    assert.equal(result.ok, true);
    assert.equal(result.exitCode, 0);
    assert.equal(result.answer.answer, "not on record");
    assert.equal(result.answer.onRecord, false);
    assert.equal(result.answer.status, null);
    assert.equal(result.answer.receiptId, "PRC-example");
    assert.deepEqual(result.settlement, settlement);
    assert.deepEqual(lines.at(-2), ["answer", "not on record"]);
    assert.deepEqual(readPayeeAnswer(notOnRecord), result.answer);
  });

  it("reports an on record wallet separately from a miss", () => {
    const answer = readPayeeAnswer({
      on_record: true,
      status: "active",
      wallet: WALLET,
      chain: "evm",
      receipt_id: "PRC-live",
      schema: "proof_rail.payee_check.v1"
    });

    assert.equal(answer.answer, "on record");
    assert.equal(answer.onRecord, true);
    assert.equal(answer.status, "active");
    assert.equal(readPayeeAnswer({ on_record: "false" }), null);
    assert.equal(readPayeeAnswer(null), null);
  });

  it("does not retry when the first response is not a payment challenge", async () => {
    const fetched = scriptedFetch([
      response({ status: 422, body: "{\"error\":\"invalid wallet\"}" })
    ]);
    let signed = false;
    const result = await checkPayee(WALLET, {
      fetchImpl: fetched.fetchImpl,
      payer: PAYER,
      signTypedData: async () => {
        signed = true;
        return SIGNATURE;
      }
    });

    assert.equal(fetched.calls.length, 1);
    assert.equal(signed, false);
    assert.equal(result.ok, false);
    assert.equal(result.exitCode, 1);
    assert.equal(result.answer, null);
    assert.equal(result.bodyText, "{\"error\":\"invalid wallet\"}");
  });

  it("stops before the paid call when the network is refused", async () => {
    const doc = payeeDoc();
    doc.accepts = [{ ...REQUIREMENT, network: "eip155:not-a-chain" }];
    const fetched = scriptedFetch([
      response({
        status: 402,
        headers: { "payment-required": paymentRequiredHeader(doc) },
        body: "{}"
      }),
      response({ status: 200, body: "{}" })
    ]);

    await assert.rejects(
      () =>
        checkPayee(WALLET, {
          fetchImpl: fetched.fetchImpl,
          payer: PAYER,
          now: NOW,
          nonce: NONCE,
          signTypedData: async () => SIGNATURE
        }),
      /refusing network eip155:not-a-chain/
    );
    assert.equal(fetched.calls.length, 1);
  });
});

describe("command line", () => {
  it("exits before loading a signer when BUYER_PRIVATE_KEY is unset", () => {
    const script = fileURLToPath(new URL("../x402-buyer.mjs", import.meta.url));
    const env = { ...process.env };
    delete env.BUYER_PRIVATE_KEY;

    const result = spawnSync(process.execPath, [script, WALLET], {
      encoding: "utf8",
      env
    });

    assert.equal(result.status, 1);
    assert.match(result.stderr, /Set BUYER_PRIVATE_KEY/);
    assert.equal(result.stdout, "");
  });
});
