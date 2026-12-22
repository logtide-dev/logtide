import { describe, it, expect } from 'vitest';
import { keepAttribution, ruleAttribution } from '../../../modules/sigma/attribution.js';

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

  it('writes the source and licence of a SigmaHQ rule into its copy', () => {
    const original = { author: 'Florian Roth', sigmahq_path: 'rules/web/a.yml', sigmahq_commit: 'abc' };
    const text = keepAttribution('title: copy\nauthor: Florian Roth\n', original);
    const copy = ruleAttribution({ raw_yaml: text });

    expect(copy.sourceUrl).toBe('https://github.com/SigmaHQ/sigma/blob/abc/rules/web/a.yml');
    expect(copy.license).toEqual(ruleAttribution(original).license);
    expect(copy.author).toBe('Florian Roth');
    // A copy of the copy gets the lines once.
    expect(keepAttribution(text, { raw_yaml: text })).toBe(text);
  });

  it('leaves a licence the rule states, and takes no other links from a text', () => {
    const original = { sigmahq_path: 'rules/a.yml', raw_yaml: 'license: MIT\n' };
    expect(keepAttribution('license: MIT\n', original).match(/^license:/gm)).toHaveLength(1);
    expect(ruleAttribution({ raw_yaml: 'source: javascript:alert(1)\n' }).sourceUrl).toBeNull();
    expect(keepAttribution('title: mine\n', { raw_yaml: 'title: mine\n' })).toBe('title: mine\n');
  });

  it('says nothing when the rule has nothing', () => {
    expect(ruleAttribution({ raw_yaml: 'title: x\n' })).toEqual({ author: null, sourceUrl: null, license: null });
  });
});
