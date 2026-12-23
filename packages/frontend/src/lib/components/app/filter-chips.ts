/** One active filter: what it says, for example "Severity: High", and how to take it away. */
export interface FilterChip {
  label: string;
  onRemove: () => void;
}
