import { defineMap, type DataAlias, type DataArray, type DataNode, type DataObject, type DataScalar } from 'vibe-agent-toolkit/authoring';

const spelledScalar = (node: DataScalar): string => (node.type === 'number' ? node.lexeme : String(node.value));
const spelledList = ({ items }: DataArray): string => `[${items.map(spelled).join(',')}]`;
const spelledObject = ({ entries }: DataObject): string => `{${entries.map(({ key, value }) => [spelled(key), spelled(value)].join(':')).join(',')}}`;
const spelledAlias = ({ target }: DataAlias): string => `*${spelled(target)}`;

/** Every type of node by name and no other, so a type added later stops this from compiling. */
function spelled(node: DataNode): string {
  switch (node.type) {
    case 'object': return spelledObject(node);
    case 'array': return spelledList(node);
    case 'alias': return spelledAlias(node);
    case 'string': case 'number': case 'boolean': case 'null': return spelledScalar(node);
  }
}

/** Every document as it is written, and where its `name` is. */
export default defineMap({
  input: { kinds: ['json', 'jsonc', 'jsonl', 'yaml'] },
  tables: { documents: { written: { type: 'text', max: 200 }, line: { type: 'integer', nullable: true } } },
  map: ({ tree, nodeAt, positionAt }) => ({
    documents: tree.documents.map((document) => {
      const name = nodeAt(document, 'name');
      return { written: spelled(document).slice(0, 200), line: name === null ? null : positionAt(name.start).line };
    }),
  }),
});
