import type { CanvasDocument, CanvasEdge } from '../../shared/types.ts';
import { canvasPortMode } from '../../shared/canvas-ports.ts';
import { lipsyncConflictIssue, NodeValidationError } from '../../shared/node-validation.ts';

export function validateNewLipsyncConnections(next: CanvasDocument, previousEdges: CanvasEdge[] = []) {
  const nodes = new Map(next.nodes.map(node => [node.id, node]));
  const existing = new Map(previousEdges.map(edge => [edge.id, edge]));
  const inputs = new Map<string, { source: string; added: boolean }>();
  for (const edge of next.edges) {
    const target = nodes.get(edge.target);
    const source = nodes.get(edge.source);
    if (target?.type !== 'video' || !source) continue;
    const channel = source.type === 'editor' ? 'video' : source.type;
    if (channel !== 'video' && channel !== 'audio') continue;
    if (canvasPortMode(target) !== 'lipsync') continue;
    const original = existing.get(edge.id);
    const added = original?.source !== edge.source || original.target !== edge.target;
    const key = `${target.id}:${channel}`;
    const prior = inputs.get(key);
    if (prior && prior.source !== edge.source && (added || prior.added)) {
      const issue = lipsyncConflictIssue(target);
      throw new NodeValidationError(issue.message, issue.code);
    }
    inputs.set(key, { source: edge.source, added: added || Boolean(prior?.added) });
  }
}
