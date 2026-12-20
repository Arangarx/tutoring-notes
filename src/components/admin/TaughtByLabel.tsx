/** Shared "Taught by" line for a session this viewer can see but cannot open. */
export function TaughtByLabel({ name }: { name: string }) {
  return <span className="ml-2 text-xs">Taught by {name}</span>;
}
