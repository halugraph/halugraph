/**
 * *(maps, spec §3.2)* The fields of an idea: what it is (idea, question, decision) and what it became, as links
 * `graph#node` or `graph`, each with a button that opens it.
 */
import { useId } from 'react';
import { Box, Chip, MenuItem, Select } from '@mui/material';
import { IDEA_STATUSES, ideaStatus, parseMapLink, updateNode, type GraphNode, type IdeaStatus } from '../../../shared';
import { openMapLink } from '../../state/mapRules';
import { useStore } from '../../state/store';
import { monoFont } from '../../theme';
import { CommitField, FieldRow } from './fields';
import { Section } from './Section';

const STATUS_LABELS: Record<IdeaStatus, string> = { idea: 'Idea', question: 'Question', decision: 'Decision' };

/** The links in what was typed: separated by commas or spaces, each once. */
export function parseLinks(text: string): string[] {
  return [...new Set(text.split(/[\s,]+/).filter(Boolean))];
}

/** Why the typed links cannot be used (null when they can). */
export function linksProblem(text: string): string | null {
  const bad = parseLinks(text).find((l) => !parseMapLink(l));
  return bad === undefined ? null : `“${bad}” is not a link. Write a graph (echo) or a node in it (main#echo).`;
}

/** Status and "Became" of an idea. */
export function IdeaFields({ graph, node }: { graph: string; node: GraphNode }) {
  const statusId = useId();
  const became = node.became ?? [];
  const update = (patch: Parameters<typeof updateNode>[2]) => useStore.getState().updateGraph(graph, (g) => updateNode(g, node.id, patch));
  return (
    <Section id="idea" title="Idea">
      <FieldRow label="Status" htmlFor={statusId}>
        <Select
          id={statusId}
          fullWidth
          size="small"
          value={ideaStatus(node)}
          onChange={(e) => {
            const status = e.target.value as IdeaStatus;
            // (no status in the file means idea)
            update({ status: status === 'idea' ? undefined : status });
          }}
          inputProps={{ 'aria-label': 'Status' }}
          sx={{ '& .MuiSelect-select': { py: '4px' } }}
        >
          {IDEA_STATUSES.map((s) => (
            <MenuItem key={s} value={s}>
              {STATUS_LABELS[s]}
            </MenuItem>
          ))}
        </Select>
      </FieldRow>
      <CommitField
        label="Became"
        value={became.join(', ')}
        mono
        placeholder="main#echo, synth/voice"
        validate={linksProblem}
        onCommit={(text) => {
          const links = parseLinks(text);
          update({ became: links.length ? links : undefined });
        }}
      />
      {became.length > 0 && (
        <Box sx={{ display: 'flex', flexWrap: 'wrap', gap: 0.5, mt: 0.5 }}>
          {became.map((link) => (
            <Chip key={link} size="small" variant="outlined" label={link} aria-label={`Open ${link}`} onClick={() => openMapLink(link)} sx={{ fontFamily: monoFont, fontSize: 11 }} />
          ))}
        </Box>
      )}
    </Section>
  );
}
