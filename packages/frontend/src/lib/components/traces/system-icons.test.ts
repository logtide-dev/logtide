import { describe, it, expect } from 'vitest';
import { systemIcon, SYSTEM_ICONS } from './system-icons';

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
      expect(icon.path, key).toMatch(/^[Mm]/);
      expect(icon.path.length, key).toBeGreaterThan(20);
    }
  });
});
