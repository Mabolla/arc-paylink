import { createRequire } from "node:module";
import { describe, expect, it, vi } from "vitest";

const require = createRequire(import.meta.url);
const { readDeploymentReceipt } = require("../scripts/lib/read-deployment-receipt.cjs");
const { TransactionReceiptNotFoundError } = require("viem");
const hash = `0x${"1".repeat(64)}`;

describe("historical deployment receipt verification input", () => {
  const blockNumber = 21876743n;
  const blockHash = `0x${"2".repeat(64)}`;
  const receipt = { transactionHash: hash, blockNumber, blockHash, transactionIndex: 0, status: "success" };
  const options = { blockNumber, wait: async () => {} };
  function missingIndex() {
    return {
      getTransactionReceipt: vi.fn().mockRejectedValue(new TransactionReceiptNotFoundError({ hash })),
      getBlock: vi.fn().mockResolvedValue({ number: blockNumber, hash: blockHash, transactions: [hash] }),
      getBlockReceipts: vi.fn().mockResolvedValue([receipt]),
    };
  }

  it("recovers the original receipt from the canonical block after four misses", async () => {
    const client = missingIndex();
    await expect(readDeploymentReceipt(client, hash, options)).resolves.toBe(receipt);
    expect(client.getTransactionReceipt).toHaveBeenCalledTimes(4);
    expect(client.getBlockReceipts).toHaveBeenCalledWith({ blockNumber });
  });

  it.each([
    { rows: [] },
    { rows: [receipt, receipt] },
    { rows: [{ ...receipt, transactionHash: blockHash }] },
    { rows: [{ ...receipt, blockHash: hash }] },
    { rows: [{ ...receipt, blockNumber: 1n }] },
    { rows: [{ ...receipt, transactionIndex: 1 }] },
  ])("rejects missing or inconsistent evidence #%#", async ({ rows }) => {
    const client = missingIndex();
    client.getBlockReceipts.mockResolvedValue(rows);
    await expect(readDeploymentReceipt(client, hash, options)).rejects.toThrow(/inconsistent/);
  });

  it("requires canonical inclusion before fetching receipts", async () => {
    const client = missingIndex();
    client.getBlock.mockResolvedValue({ number: blockNumber, hash: blockHash, transactions: [] });
    await expect(readDeploymentReceipt(client, hash, options)).rejects.toThrow(/absent/);
    expect(client.getBlockReceipts).not.toHaveBeenCalled();
  });

  it("fails closed if block receipts are unavailable", async () => {
    const client = missingIndex();
    client.getBlockReceipts.mockRejectedValue(new Error("method unavailable"));
    await expect(readDeploymentReceipt(client, hash, options)).rejects.toThrow(/method unavailable/);
  });

  it("recovers a transient missing receipt without changing the returned evidence", async () => {
    const receipt = { status: "success", blockNumber: 21876743n, contractAddress: "factory" };
    const getTransactionReceipt = vi.fn()
      .mockRejectedValueOnce(new TransactionReceiptNotFoundError({ hash }))
      .mockRejectedValueOnce(new TransactionReceiptNotFoundError({ hash }))
      .mockResolvedValue(receipt);
    const wait = vi.fn().mockResolvedValue(undefined);
    const onRetry = vi.fn();

    await expect(readDeploymentReceipt({ getTransactionReceipt }, hash, { wait, onRetry }))
      .resolves.toBe(receipt);
    expect(getTransactionReceipt.mock.calls).toEqual([[{ hash }], [{ hash }], [{ hash }]]);
    expect(wait.mock.calls).toEqual([[1000], [2000]]);
    expect(onRetry.mock.calls).toEqual([
      [{ attempt: 2, delayMs: 1000 }],
      [{ attempt: 3, delayMs: 2000 }],
    ]);
  });

  it("fails after four attempts when the receipt remains missing", async () => {
    const error = new TransactionReceiptNotFoundError({ hash });
    const getTransactionReceipt = vi.fn().mockRejectedValue(error);
    const wait = vi.fn().mockResolvedValue(undefined);

    await expect(readDeploymentReceipt({ getTransactionReceipt }, hash, { wait })).rejects.toBe(error);
    expect(getTransactionReceipt).toHaveBeenCalledTimes(4);
    expect(wait.mock.calls).toEqual([[1000], [2000], [4000]]);
  });

  it("fails immediately on a different error", async () => {
    const error = new Error("unexpected RPC response");
    const getTransactionReceipt = vi.fn().mockRejectedValue(error);
    const wait = vi.fn();

    await expect(readDeploymentReceipt({ getTransactionReceipt }, hash, { wait })).rejects.toBe(error);
    expect(getTransactionReceipt).toHaveBeenCalledTimes(1);
    expect(wait).not.toHaveBeenCalled();
  });
});
