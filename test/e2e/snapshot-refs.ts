/** The refs in a snapshot's text, each with the role and name its line shows: `- button "Send" [ref=e2]`. */
export function snapshotRefs(answer: { data: { output: { snapshot: string } } }): Record<string, { name: string; role: string }> {
  return Object.fromEntries([...answer.data.output.snapshot.matchAll(/- (\w+) "([^"]*)"[^\n]*?\bref=(e\d+)/g)]
    .map((m) => [m[3]!, { role: m[1]!, name: m[2]! }]));
}
