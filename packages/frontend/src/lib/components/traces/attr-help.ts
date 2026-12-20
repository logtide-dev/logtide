/** Examples of the attribute filter, shown by its help button. Every one is checked against the parser. */
export const ATTR_EXAMPLES: { example: string; meaning: string }[] = [
  { example: 'http.route:/api/checkout', meaning: 'Attribute equals the value' },
  { example: '-retry:true', meaning: 'Attribute is not the value' },
  { example: 'db.system.name:(redis OR mysql)', meaning: 'Attribute is one of the values' },
  { example: 'user.name:"Ada Lovelace"', meaning: 'Value with spaces' },
  { example: 'db.query.text:*orders*', meaning: 'Attribute contains the text' },
  { example: 'exception.type:*', meaning: 'Attribute exists' },
  { example: '-user.id:*', meaning: 'Attribute does not exist' },
  { example: 'resource.host.name:web-1', meaning: 'Resource attribute of the span' },
  { example: 'http.response.status_code:>=500', meaning: 'Attribute is a number, at least 500' },
  { example: 'duration:>500ms', meaning: 'Trace duration above 500 ms' },
  { example: 'spans:>=10', meaning: 'Trace has at least 10 spans' },
];

/** Examples of the Analyze tab, where a clause applies to spans. */
export const SPAN_ATTR_EXAMPLES: { example: string; meaning: string }[] = [
  ...ATTR_EXAMPLES.filter((row) => !row.example.startsWith('duration:') && !row.example.startsWith('spans:')),
  { example: 'duration:>200ms', meaning: 'Span duration above 200 ms' },
];

export const ATTR_NOTE =
  'Service, operation and status are filters of their own, not keys. Comparisons (>, >=, <, <=) read plain numbers; a bare duration is in milliseconds, and units (ns, us, ms, s, m, h) only work on duration. Two comparisons on one key make a range. Free text does not work here: write key:value.';
