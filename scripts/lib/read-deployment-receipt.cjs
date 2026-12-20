const { setTimeout: delay } = require("node:timers/promises");
const { TransactionReceiptNotFoundError } = require("viem");

// Arc's public RPC occasionally returns null for an already confirmed historical
// receipt. If the hash index misses, look up the pinned canonical block instead.
// Verification of the returned receipt remains the caller's responsibility.
async function readDeploymentReceipt(client, hash, options = {}) {
  const wait = options.wait || delay;
  const onRetry = options.onRetry || (() => {});
  const retryDelays = [1000, 2000, 4000];

  for (let attempt = 0; ; attempt += 1) {
    try {
      return await client.getTransactionReceipt({ hash });
    } catch (error) {
      if (!(error instanceof TransactionReceiptNotFoundError)) throw error;
      if (attempt >= retryDelays.length) {
        if (options.blockNumber == null) throw error;
        return readFromBlock(client, hash, options.blockNumber);
      }
      onRetry({ attempt: attempt + 2, delayMs: retryDelays[attempt] });
      await wait(retryDelays[attempt]);
    }
  }
}

async function readFromBlock(client, hash, blockNumber) {
  const block = await client.getBlock({ blockNumber });
  const index = block.transactions.indexOf(hash);
  if (block.number !== blockNumber || !block.hash || index < 0) {
    throw new Error("Deployment transaction absent from canonical block");
  }
  const receipts = await client.getBlockReceipts({ blockNumber });
  const matches = receipts.filter(r => r.transactionHash === hash);
  const receipt = matches[0];
  if (matches.length !== 1 || receipt.blockHash !== block.hash ||
      receipt.blockNumber !== blockNumber || receipt.transactionIndex !== index) {
    throw new Error("Missing or inconsistent deployment block receipt");
  }
  return receipt;
}

module.exports = { readDeploymentReceipt };
