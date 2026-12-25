# @logtide/sigma-engine

Sigma rule engine for TypeScript, by [LogTide](https://logtide.dev). It tells you which [Sigma](https://sigmahq.io) rules match an event, in Node.js and in the browser. It is not the official SigmaHQ engine.

```bash
npm install @logtide/sigma-engine
```

```ts
import { loadRules } from '@logtide/sigma-engine';

const rules = loadRules(yaml); // one text or a list
for (const { rule, matchedFields } of rules.match(event)) {
  console.log(rule.title, matchedFields);
}
```

- `rules.problems` lists the rules that were left out, and why. Always look at it.
- `rules.explain(event, ruleId)` shows why a rule matched or stayed silent.
- `rules.correlate({ time: 'timestamp' })` follows correlation rules and the older `count()`.
- `toSql(rule, options)` turns a rule into a PostgreSQL or ClickHouse query.
- `npx @logtide/sigma-engine test rules/` tests rules against sample events in CI.

The [guide](https://logtide.dev/docs/sigma-engine/) explains each of them. To try a rule without installing anything, use the [online tester](https://logtide.dev/sigma/).

`compare/` runs the same rules on the same events with sigma-cli and RSigma: the commands are at the top of its Dockerfile.
