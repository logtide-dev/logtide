/** Name of a project for a row label; a removed project falls back to a neutral word. */
export function projectLabel(projects: { id: string; name: string }[], id: string): string {
  return projects.find((p) => p.id === id)?.name ?? 'Unknown project';
}
