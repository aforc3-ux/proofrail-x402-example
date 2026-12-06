
# proofrail-x402-example

[![ARL check](https://arlcoin.io/api/v1/verifications/0xae7ae22c958bf257fb33273d27ac2dda701ca6de8fb94cab85ed1a1306fd3931/badge.svg)](https://arlcoin.io/verify/?id=0xae7ae22c958bf257fb33273d27ac2dda701ca6de8fb94cab85ed1a1306fd3931)

The tests at commit 8015ebeb1e4e304c4e5d69f92e78872606982bda were independently re-run and signed.

A minimal buyer for the Proof Rail payee check over x402.

Proof Rail tells an agent whether a wallet is verified to belong to the payee it expects, before it sends funds. Each check costs 0.01 USDC on Base mainnet and returns a signed receipt (PRC-...).

## What happens

1. The script POSTs to https://proofrail.me/api/v1/agent/payee-check with `{"wallet":"0x...","chain":"evm"}`.
2. The server replies 402 with the payment terms in the `PAYMENT-REQUIRED` header.
3. The script signs a USDC transferWithAuthorization (EIP-3009). You pay no gas.
4. It retries with the payment, and prints the result and receipt.
5. When the paid body has `on_record` set to false, the script prints `not on record`. That is a finished check. The wallet is simply not on a current public record.

## Run it

Needs Node 20+ and a Base wallet holding a little USDC. Use a dedicated low-balance wallet.

```
npm install
export BUYER_PRIVATE_KEY=0x...   # your own wallet, never commit it
node x402-buyer.mjs 0xWALLET_TO_CHECK
```

## Tests

```
npm test
```

The tests use Node's built-in runner. They mock the payee check, including a not on record answer, and they run offline with no private key.

## Limits

- 0.01 USDC per check, settled by the Coinbase CDP facilitator, which screens payer wallets for sanctions.
- Each payer wallet is capped at $100 per calendar month.
- Rate limits apply per IP and per payer wallet.
- Need more volume or an invoice? Ask for a named API key.

## Terms

Paying for a check means you accept https://proofrail.me/terms. Proof Rail is operated by House of Borel LLC d/b/a Proof Rail. A result describes what we could verify at the time of the check. It is not a promise about the counterparty.

## License

MIT


