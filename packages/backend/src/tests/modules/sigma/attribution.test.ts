import { describe, it, expect } from 'vitest';
import { ruleAttribution } from '../../../modules/sigma/attribution.js';

describe('ruleAttribution', () => {
  it('gives a SigmaHQ rule its author, the file it comes from and the licence', () => {
    expect(
      ruleAttribution({ author: 'Florian Roth', sigmahq_path: 'rules/web/a b.yml', sigmahq_commit: 'abc123' })
    ).toEqual({
      author: 'Florian Roth',
      sourceUrl: 'https://github.com/SigmaHQ/sigma/blob/abc123/rules/web/a%20b.yml',
      license: {
        name: 'Detection Rule License 1.1',
        url: 'https://github.com/SigmaHQ/Detection-Rule-License',
      },
    });
  });

  it('reads author and licence from the text of an imported rule', () => {
    expect(ruleAttribution({ raw_yaml: "title: x\nauthor: 'Jane Doe'\nlicense: MIT\n" })).toEqual({
      author: 'Jane Doe',
      sourceUrl: null,
      license: { name: 'MIT', url: null },
    });
  });

  it('says nothing when the rule has nothing', () => {
    expect(ruleAttribution({ raw_yaml: 'title: x\n' })).toEqual({ author: null, sourceUrl: null, license: null });
  });
});
