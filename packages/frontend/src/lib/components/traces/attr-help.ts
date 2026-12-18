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
];

export const ATTR_NOTE =
  'Service, operation, status and duration are filters of their own, not keys. Free text does not work here: write key:value.';
