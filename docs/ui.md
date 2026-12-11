# Supply UI

Run `npm run ui` from the repository root, then open http://127.0.0.1:4173.
The local HTTP server reads `data/full-history.sqlite` in read-only mode.
To use a different lean database, pass its path as the first argument.

```bash
npm run ui -- data/trial.sqlite
```

The database needs at least one committed block in a contiguous range starting
at genesis. See the [scanner guide](scanner.md) to build one. For a UI-only
checkout, run `npm run ui:demo` to preview a labeled, synthetic dataset in
memory. Both commands bind to loopback. Set `PORT` to use a different port and
press Ctrl-C to stop the server.

Use the slider or enter a block height and select the magnifying glass to view a historical
snapshot. **Total Supply** is the sum of **Unspendable** and **Potentially
spendable** at the selected block. The bar and legend show how four categories
add up to the 21 million BTC reference:

- **Unspendable** includes the genesis block reward, `OP_RETURN` and oversized
  scripts, duplicate mining rewards (BIP30), and `OP_FALSE` outputs.
- **Potentially spendable** includes coins that may be spent if their spending
  conditions are met.
- **Future issuance** shows the maximum new BTC miners can claim after the
  selected block, with a breakdown by halving era.
- **Never issued** shows the gap due to past mining payout shortfalls and
  rounding at halvings. Its breakdown is **Unclaimed mining rewards** and
  **Halving rounding gap**.

Select a bar segment or its legend row to expand the same category. One category
opens at a time. Changing the block updates the totals and breakdowns, including
the BIP30 records, tracked `OP_FALSE` outputs, and unclaimed mining reward
history available at that height. Amounts are calculated in integer satoshis and
displayed in BTC. Small bar segments are widened to make them easier to select.
