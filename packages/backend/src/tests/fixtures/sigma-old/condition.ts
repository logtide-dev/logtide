/**
 * How 1.9.3 read a condition (condition-evaluator.ts of that release), with the
 * selections already evaluated. Kept to prove that the upgrade changes nothing.
 */
export function oldCondition(condition: string, selections: Record<string, boolean>): boolean {
  const tokens = condition
    .toLowerCase()
    .replace(/(\d+)\s+of/g, '$1_OF')
    .replace(/\(/g, ' ( ')
    .replace(/\)/g, ' ) ')
    .replace(/\band\b/g, ' AND ')
    .replace(/\bor\b/g, ' OR ')
    .replace(/\bnot\b/g, ' NOT ')
    .replace(/\bof\b/g, ' OF ')
    .replace(/\ball\b/g, ' ALL ')
    .split(/\s+/)
    .filter((t) => t.length > 0);
  const names = Object.keys(selections);
  let i = 0;

  const or = (): boolean => {
    let result = and();
    while (tokens[i] === 'OR') {
      i++;
      const next = and();
      result = result || next;
    }
    return result;
  };
  const and = (): boolean => {
    let result = term();
    while (tokens[i] === 'AND') {
      i++;
      const next = term();
      result = result && next;
    }
    return result;
  };
  const term = (): boolean => {
    if (i >= tokens.length) return false;
    const token = tokens[i];
    if (token === 'NOT') {
      i++;
      return !term();
    }
    if (token === '(') {
      i++;
      const inner = or();
      if (tokens[i] === ')') i++;
      return inner;
    }
    if (/^\d+_OF$/.test(token) || token === 'ALL') {
      i++;
      if (token === 'ALL' && tokens[i] === 'OF') i++;
      const pattern = i < tokens.length ? tokens[i] : '';
      i++;
      const matching =
        pattern === 'them'
          ? names
          : pattern.includes('*')
            ? names.filter((n) => new RegExp(`^${pattern.replace(/\*/g, '.*')}$`).test(n))
            : names.filter((n) => n === pattern);
      if (matching.length === 0) return false;
      if (token === 'ALL') return matching.every((n) => selections[n]);
      return matching.filter((n) => selections[n]).length >= parseInt(token, 10);
    }
    i++;
    return selections[token] ?? false;
  };
  return or();
}
