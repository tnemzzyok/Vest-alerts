# Vest alerts (cloud)
Checks Bitcoin, Nasdaq, oil, gold and the S&P 500 on Vest every hour and sends a phone alert through ntfy when the 20 EMA crosses the 50 EMA on the 1-hour chart. Each alert includes the entry, stop, target and size. **It never places trades.**

- Rules and sizing live in `config.json`: a $500 account, $2 risk per trade, $1 when the market is volatile.
- The phone topic is stored in the repo secret `NTFY_TOPIC`, so it doesn't appear in the code.
- To run a test: Actions → Vest alerts → Run workflow → tick "test".
