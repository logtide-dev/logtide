import { describe, it, expect } from 'vitest';
import { systemIcon, SYSTEM_ICONS, SYSTEM_ALIASES } from './system-icons';
import source from './system-icons.ts?raw';

describe('systemIcon', () => {
  it.each(['postgresql', 'postgres', 'pg', ' PostgreSQL ', 'PG'])('maps %j to PostgreSQL', (value) => {
    expect(systemIcon(value)?.title).toBe('PostgreSQL');
  });

  it.each([
    ['apache.kafka', 'Apache Kafka'],
    ['kafka', 'Apache Kafka'],
    ['gcp_pubsub', 'Google Pub/Sub'],
    ['gcp.gemini', 'Google Gemini'],
    ['mongo', 'MongoDB'],
    ['rabbitmq', 'RabbitMQ'],
    ['anthropic', 'Anthropic'],
  ])('maps the alias %s to %s', (value, title) => {
    expect(systemIcon(value)?.title).toBe(title);
  });

  it('returns null for unknown, empty and inherited names', () => {
    expect(systemIcon('some-homegrown-db')).toBeNull();
    expect(systemIcon('')).toBeNull();
    expect(systemIcon('   ')).toBeNull();
    expect(systemIcon('constructor')).toBeNull();
    expect(systemIcon('__proto__')).toBeNull();
  });

  it('has a title and a path starting with M or m for every entry', () => {
    const entries = Object.entries(SYSTEM_ICONS);
    expect(entries.length).toBeGreaterThan(15);
    for (const [key, icon] of entries) {
      expect(icon.title, key).not.toBe('');
      if (icon.glyph) continue;
      expect(icon.path, key).toMatch(/^[Mm]/);
      expect(icon.path.length, key).toBeGreaterThan(20);
    }
  });
});

describe('semantic convention values', () => {
  // db.system.name / db.system, messaging.system, gen_ai.provider.name / gen_ai.system,
  // current and legacy spellings.
  const CASES: Array<[string, string]> = [
    ['mssql', 'Microsoft SQL Server'],
    ['microsoft.sql_server', 'Microsoft SQL Server'],
    ['sqlserver', 'Microsoft SQL Server'],
    ['oracle', 'Oracle'],
    ['oracle.db', 'Oracle'],
    ['aws.dynamodb', 'Amazon DynamoDB'],
    ['dynamodb', 'Amazon DynamoDB'],
    ['aws.redshift', 'Amazon Redshift'],
    ['redshift', 'Amazon Redshift'],
    ['aws_sqs', 'Amazon SQS'],
    ['aws.sqs', 'Amazon SQS'],
    ['aws.sns', 'Amazon SNS'],
    ['aws', 'AWS'],
    ['aws.bedrock', 'Amazon Bedrock'],
    ['openai', 'OpenAI'],
    ['azure.ai.openai', 'Azure OpenAI'],
    ['az.ai.openai', 'Azure OpenAI'],
    ['azure.ai.inference', 'Azure AI'],
    ['servicebus', 'Azure Service Bus'],
    ['eventhubs', 'Azure Event Hubs'],
    ['eventgrid', 'Azure Event Grid'],
    ['cosmosdb', 'Azure Cosmos DB'],
    ['gcp_pubsub', 'Google Pub/Sub'],
    ['gcp.spanner', 'Google Cloud Spanner'],
    ['spanner', 'Google Cloud Spanner'],
    ['gcp.bigquery', 'Google BigQuery'],
    ['gcp.vertex_ai', 'Google Cloud Vertex AI'],
    ['vertex_ai', 'Google Cloud Vertex AI'],
    ['gcp.gemini', 'Google Gemini'],
    ['gcp.gen_ai', 'Google Gemini'],
    ['memcached', 'Memcached'],
    ['couchbase', 'Couchbase'],
    ['couchdb', 'Apache CouchDB'],
    ['hbase', 'Apache HBase'],
    ['hive', 'Apache Hive'],
    ['db2', 'IBM Db2'],
    ['ibm.db2', 'IBM Db2'],
    ['mariadb', 'MariaDB'],
    ['maria', 'MariaDB'],
    ['trino', 'Trino'],
    ['teradata', 'Teradata'],
    ['rocketmq', 'Apache RocketMQ'],
    ['pulsar', 'Apache Pulsar'],
    ['activemq', 'Apache ActiveMQ'],
    ['jms', 'JMS'],
    ['cohere', 'Cohere'],
    ['deepseek', 'DeepSeek'],
    ['groq', 'Groq'],
    ['perplexity', 'Perplexity'],
    ['x_ai', 'xAI'],
    ['xai', 'xAI'],
    ['ibm.watsonx.ai', 'IBM Watson'],
  ];

  it.each(CASES)('resolves %s to %s', (value, title) => {
    expect(systemIcon(value)?.title).toBe(title);
    expect(systemIcon(value.toUpperCase())?.title).toBe(title);
  });
});

describe('icon table integrity', () => {
  it('maps every alias to an existing icon and never shadows an icon id', () => {
    for (const [alias, key] of Object.entries(SYSTEM_ALIASES)) {
      expect(SYSTEM_ICONS[key], alias).toBeDefined();
      expect(alias, alias).toBe(alias.trim().toLowerCase());
      expect(Object.prototype.hasOwnProperty.call(SYSTEM_ICONS, alias), alias).toBe(false);
    }
  });

  it('has no duplicate icon ids or alias names in the source', () => {
    const iconsBlock = source.slice(source.indexOf('const ICONS'), source.indexOf('const ALIASES'));
    const ids = [...iconsBlock.matchAll(/^ {2}"?([\w.]+)"?: \{/gm)].map((m) => m[1]);
    expect(ids.length).toBe(Object.keys(SYSTEM_ICONS).length);
    expect(new Set(ids).size).toBe(ids.length);
    const aliasBlock = source.slice(source.indexOf('const ALIASES'), source.indexOf('const has'));
    const aliases = [...aliasBlock.matchAll(/^ {2}"([^"]+)": /gm)].map((m) => m[1]);
    expect(aliases.length).toBe(Object.keys(SYSTEM_ALIASES).length);
    expect(new Set(aliases).size).toBe(aliases.length);
  });

  const ARGS: Record<string, number> = { m: 2, l: 2, h: 1, v: 1, c: 6, s: 4, q: 4, t: 2, a: 7, z: 0 };

  const NUM = /^[\s,]*(-?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?)/;
  const FLAG = /^[\s,]*([01])/;

  /** Parses path data strictly (arc flags may be packed, as in "a1 1 0 011 1") and returns the command count. */
  function parse(d: string): number {
    let rest = d;
    let cmd = '';
    let commands = 0;
    for (;;) {
      rest = rest.replace(/^[\s,]+/, '');
      if (!rest) break;
      if (/^[a-zA-Z]/.test(rest)) {
        cmd = rest[0];
        rest = rest.slice(1);
        expect(ARGS[cmd.toLowerCase()], 'command ' + cmd).toBeDefined();
        commands++;
        if (cmd.toLowerCase() === 'z') continue;
      }
      expect(cmd, 'path starts with a command').not.toBe('');
      const n = ARGS[cmd.toLowerCase()];
      expect(n, 'arguments after z').toBeGreaterThan(0);
      for (let k = 0; k < n; k++) {
        const re = cmd.toLowerCase() === 'a' && (k === 3 || k === 4) ? FLAG : NUM;
        const m = rest.match(re);
        expect(m, 'argument ' + k + ' of ' + cmd + ' near ' + rest.slice(0, 20)).not.toBeNull();
        rest = rest.slice(m![0].length);
      }
    }
    return commands;
  }

  it('has valid 24x24 path data for every brand mark', () => {
    for (const [key, icon] of Object.entries(SYSTEM_ICONS)) {
      if (icon.glyph) continue;
      expect(icon.path, key).toMatch(/^M/i);
      expect(parse(icon.path), key).toBeGreaterThan(2);
    }
  });

  it('uses a generic glyph without a path for systems that have no licensed mark', () => {
    const glyphs = Object.entries(SYSTEM_ICONS).filter(([, i]) => i.glyph);
    expect(glyphs.length).toBeGreaterThan(0);
    for (const [key, icon] of glyphs) {
      expect(['database', 'queue'], key).toContain(icon.glyph);
      expect(icon.path, key).toBe('');
    }
    expect(systemIcon('db2')?.glyph).toBe('database');
    expect(systemIcon('activemq')?.glyph).toBe('queue');
    expect(systemIcon('postgresql')?.glyph).toBeUndefined();
  });
});

describe('fallback', () => {
  it.each(['some-homegrown-db', 'tikv-ish', 'azure.unknown', 'aws.', 'oracle.', ' ', 'hasOwnProperty', 'toString'])(
    'returns null for %j',
    (value) => {
      expect(systemIcon(value)).toBeNull();
    }
  );

  it('returns null for non-string values', () => {
    expect(systemIcon(undefined as unknown as string)).toBeNull();
    expect(systemIcon(42 as unknown as string)).toBeNull();
  });
});
