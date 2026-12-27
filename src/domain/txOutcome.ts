/** The transaction reached the network, but nothing could confirm whether it settled. */
export class TxOutcomeUnknownError extends Error {
  readonly hash: string;
  readonly explorerUrl: string;

  constructor(hash: string) {
    super(
      `Transaction ${hash.slice(0, 8)}... was sent, but Testnet did not confirm the result. It may have gone through, so check it before you try again.`,
    );
    this.name = "TxOutcomeUnknownError";
    this.hash = hash;
    this.explorerUrl = `https://stellar.expert/explorer/testnet/tx/${hash}`;
  }
}
