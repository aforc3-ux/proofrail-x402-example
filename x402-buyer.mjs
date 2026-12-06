// Minimal x402 buyer for the Proof Rail payee check.
// The private key comes from BUYER_PRIVATE_KEY and is never printed.
//
//   npm install
//   export BUYER_PRIVATE_KEY=0x...
//   node x402-buyer.mjs 0xWALLET_TO_CHECK
import { randomBytes } from "node:crypto";
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";

export const PAYEE_CHECK_URL = "https://proofrail.me/api/v1/agent/payee-check";

export function isEvmWallet(wallet) {
  return typeof wallet === "string" && /^0x[0-9a-fA-F]{40}$/.test(wallet);
}

// The unpaid payee check: POST {"wallet","chain":"evm"} as JSON.
export function buildPayeeCheckRequest(wallet, url = PAYEE_CHECK_URL) {
  return {
    url,
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ wallet, chain: "evm" })
  };
}

// PAYMENT-REQUIRED is base64 JSON. Accept only an exact EIP-155 payment.
export function decodePaymentRequired(header) {
  const doc = JSON.parse(Buffer.from(header, "base64").toString("utf8"));
  const requirement = doc.accepts && doc.accepts[0];
  const chain = /^eip155:(\d+)$/.exec(requirement && requirement.network);

  if (!chain) {
    throw new Error("refusing network " + (requirement && requirement.network));
  }

  if (requirement.scheme !== "exact") {
    throw new Error("refusing scheme " + requirement.scheme);
  }

  return { doc, requirement, chainId: Number(chain[1]) };
}

export function buildAuthorization({ from, requirement, now, nonce }) {
  return {
    from,
    to: requirement.payTo,
    value: requirement.amount,
    validAfter: String(now - 60),
    validBefore: String(now + Number(requirement.maxTimeoutSeconds || 60)),
    nonce
  };
}

export function transferAuthorizationTypedData({ requirement, chainId, authorization }) {
  return {
    domain: {
      name: requirement.extra.name,
      version: requirement.extra.version,
      chainId,
      verifyingContract: requirement.asset
    },
    types: {
      TransferWithAuthorization: [
        { name: "from", type: "address" },
        { name: "to", type: "address" },
        { name: "value", type: "uint256" },
        { name: "validAfter", type: "uint256" },
        { name: "validBefore", type: "uint256" },
        { name: "nonce", type: "bytes32" }
      ]
    },
    primaryType: "TransferWithAuthorization",
    message: {
      from: authorization.from,
      to: authorization.to,
      value: BigInt(authorization.value),
      validAfter: BigInt(authorization.validAfter),
      validBefore: BigInt(authorization.validBefore),
      nonce: authorization.nonce
    }
  };
}

export function buildPaymentPayload({ doc, requirement, authorization, signature }) {
  const payload = {
    x402Version: 2,
    resource: doc.resource,
    accepted: requirement,
    payload: { signature, authorization }
  };

  if (doc.extensions) payload.extensions = doc.extensions;
  return payload;
}

// A paid body. on_record false is a finished check: the wallet is not on record.
export function readPayeeAnswer(body) {
  if (!body || typeof body.on_record !== "boolean") return null;

  return {
    onRecord: body.on_record,
    answer: body.on_record ? "on record" : "not on record",
    status: body.status ?? null,
    wallet: body.wallet ?? null,
    chain: body.chain ?? null,
    receiptId: body.receipt_id ?? null,
    schema: body.schema ?? null
  };
}

export function settlementExplorerUrl(network, transaction) {
  if (!transaction) return null;
  if (network === "eip155:8453") return "https://basescan.org/tx/" + transaction;
  if (network === "eip155:84532") return "https://sepolia.basescan.org/tx/" + transaction;
  return null;
}

// Runs the unpaid check, then the paid retry. fetchImpl and signTypedData are
// injected so a test can supply both without a network call or a private key.
export async function checkPayee(wallet, options) {
  const log = options.log ?? (() => {});
  const request = buildPayeeCheckRequest(wallet, options.url);
  const unpaid = await options.fetchImpl(request.url, {
    method: request.method,
    headers: request.headers,
    body: request.body
  });

  log("unpaid status", unpaid.status);
  const required = unpaid.headers.get("payment-required");

  if (unpaid.status !== 402 || !required) {
    const bodyText = await unpaid.text();
    log("body", bodyText);
    return {
      ok: false,
      exitCode: 1,
      request,
      unpaidStatus: unpaid.status,
      bodyText,
      answer: null,
      settlement: null
    };
  }

  const { doc, requirement, chainId } = decodePaymentRequired(required);
  const now = options.now ?? Math.floor(Date.now() / 1000);
  const nonce = options.nonce ?? "0x" + randomBytes(32).toString("hex");
  const authorization = buildAuthorization({
    from: options.payer,
    requirement,
    now,
    nonce
  });

  log("payer", options.payer);
  log("payTo", requirement.payTo);
  log("amount", requirement.amount, requirement.asset);
  log("network", requirement.network);

  const typedData = transferAuthorizationTypedData({ requirement, chainId, authorization });
  const signature = await options.signTypedData(typedData);
  const payload = buildPaymentPayload({ doc, requirement, authorization, signature });
  const paid = await options.fetchImpl(request.url, {
    method: "POST",
    headers: {
      ...request.headers,
      "payment-signature": Buffer.from(JSON.stringify(payload)).toString("base64")
    },
    body: request.body
  });

  log("paid status", paid.status);
  const paymentResponse = paid.headers.get("payment-response");
  let settlement = null;

  if (paymentResponse) {
    settlement = JSON.parse(Buffer.from(paymentResponse, "base64").toString("utf8"));
    log("settlement", settlement);
    const explorer = settlementExplorerUrl(requirement.network, settlement.transaction);
    if (explorer) log(explorer);
  }

  const bodyText = await paid.text();
  let answer = null;

  if (paid.status === 200) {
    try {
      answer = readPayeeAnswer(JSON.parse(bodyText));
    } catch {
      answer = null;
    }
  }

  if (answer) log("answer", answer.answer);
  log("body", bodyText);

  return {
    ok: paid.status === 200,
    exitCode: paid.status === 200 ? 0 : 1,
    request,
    unpaidStatus: unpaid.status,
    status: paid.status,
    bodyText,
    answer,
    settlement,
    requirement,
    authorization,
    typedData,
    payload
  };
}

function runningAsScript() {
  const entry = process.argv[1];
  if (!entry) return false;

  try {
    return import.meta.url === pathToFileURL(realpathSync(entry)).href;
  } catch {
    return false;
  }
}

async function main() {
  const url = process.env.URL || PAYEE_CHECK_URL;
  const wallet = process.argv[2];
  const secret = process.env.BUYER_PRIVATE_KEY;

  if (!secret) {
    console.error("Set BUYER_PRIVATE_KEY to a wallet that holds USDC. Do not commit it.");
    process.exit(1);
  }

  if (!isEvmWallet(wallet)) {
    console.error("Usage: node x402-buyer.mjs 0xWALLET_TO_CHECK");
    process.exit(1);
  }

  const { privateKeyToAccount } = await import("viem/accounts");
  const account = privateKeyToAccount(secret.trim());
  const result = await checkPayee(wallet, {
    url,
    fetchImpl: globalThis.fetch,
    payer: account.address,
    signTypedData: (typedData) => account.signTypedData(typedData),
    log: console.log
  });

  process.exit(result.exitCode);
}

if (runningAsScript()) {
  await main();
}
