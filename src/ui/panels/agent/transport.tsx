/**
 * *(M6, spec §6.5)* How the connected agent talks to halugraph — `AgentPresence.transport`: `mcp` (the
 * project's MCP relay, `tools/cmd/halugraph-mcp.mjs`, started by Claude Code / Codex / *(OpenCode)* OpenCode) or `cli` (the python
 * client `tools/cmd/halugraph-client`). Shown subtly where presence is shown — the Agent panel's presence
 * card, the Welcome page's agent box (`<TransportNote/>`) and the status bar's agent item (a tiny tag +
 * the tooltip, `transportSentence` / `transportExplanation`) — with a plain-words explanation in a tooltip.
 *
 * Nothing is shown while no agent is connected (a dropped agent keeps its last transport on the server),
 * for an older server that does not send the field, or for a value outside the contract.
 */
import { Box, Tooltip } from '@mui/material';
import HubOutlined from '@mui/icons-material/HubOutlined';
import TerminalOutlined from '@mui/icons-material/TerminalOutlined';
import type { AgentPresence } from '../../../shared/types';
import { presenceOf } from '../../state/selectors';
import { BRAND, say } from '../../brand';

export type AgentTransport = NonNullable<AgentPresence['transport']>;

/** The short words for each transport ("via MCP" / "via the command-line client"). */
export const TRANSPORT_TEXT: Readonly<Record<AgentTransport, string>> = Object.freeze({
  mcp: 'via MCP',
  cli: 'via the command-line client',
});

/** The transport to show for this presence, or null (no agent connected, unknown, or not sent). */
export function shownTransport(agent: AgentPresence | null | undefined): AgentTransport | null {
  if (presenceOf(agent) === 'none') return null;
  const t = agent?.transport;
  return t === 'mcp' || t === 'cli' ? t : null;
}

function nameOf(name: string | undefined): string {
  return name?.trim() || 'The agent';
}

/** "Claude Code is connected via MCP." (a blank name reads "The agent"). */
export function transportSentence(transport: AgentTransport, name: string | undefined): string {
  return `${nameOf(name)} is connected ${TRANSPORT_TEXT[transport]}.`;
}

/** The tooltip: what the transport means for the artist, in plain words. */
export function transportExplanation(transport: AgentTransport, name: string | undefined): string {
  const who = nameOf(name);
  return transport === 'mcp'
    ? say`${who} is connected via MCP, the tool connection built into ${BRAND.agents === null ? 'Claude Code, Codex and OpenCode' : 'the agent'}: it uses halugraph's tools directly — waiting for your compiles, asking you questions, looking at your reference pictures.`
    : say`${who} is connected via the command-line client: it runs tools/cmd/halugraph-client in its terminal to talk to halugraph. That works just the same — MCP is only a more direct way to the same tools.`;
}

const ICON = { mcp: HubOutlined, cli: TerminalOutlined } as const;

/**
 * A subtle "Connected via MCP" / "Connected via the command-line client" line for a connected agent
 * (nothing otherwise). Focusable, so keyboard users reach the explanation; the tooltip describes the
 * line (`describeChild`) instead of renaming it.
 */
export function TransportNote({ agent, className }: { agent: AgentPresence | null | undefined; className?: string }) {
  const transport = shownTransport(agent);
  if (!transport) return null;
  const Icon = ICON[transport];
  // the last two words stay together ("command-line client", "via MCP"): a narrow column wraps before them
  const words = `Connected ${TRANSPORT_TEXT[transport]}`;
  const cut = words.lastIndexOf(' ', words.lastIndexOf(' ') - 1);
  return (
    <Tooltip title={transportExplanation(transport, agent?.name)} describeChild enterDelay={300}>
      <Box
        component="span"
        tabIndex={0}
        // a focusable element needs a role; "note" (ancillary content) takes its name from aria-label
        role="note"
        aria-label={`Connected ${TRANSPORT_TEXT[transport]}`}
        className={className}
        data-testid="agent-transport"
        data-transport={transport}
        sx={(t) => ({
          display: 'inline-flex',
          alignItems: 'flex-start',
          alignSelf: 'flex-start',
          gap: 0.5,
          mt: 0.25,
          maxWidth: '100%',
          fontSize: 11.5,
          lineHeight: 1.4,
          color: 'text.secondary',
          cursor: 'help',
          borderRadius: 0.5,
          // wraps in narrow columns (the Welcome box, a narrow Agent panel) rather than cutting the words off
          '& .hlg-transport-words': {
            textDecorationLine: 'underline',
            textDecorationStyle: 'dotted',
            textDecorationColor: t.palette.text.disabled,
            textUnderlineOffset: '3px',
            overflowWrap: 'anywhere',
          },
          '&:hover .hlg-transport-words': { textDecorationColor: t.palette.text.secondary },
          '&:focus-visible': { outline: `1px solid ${t.palette.primary.main}`, outlineOffset: 2 },
        })}
      >
        <Icon aria-hidden="true" sx={{ fontSize: 13, flexShrink: 0, opacity: 0.85, mt: '1.5px' }} />
        <span className="hlg-transport-words">
          {words.slice(0, cut + 1)}
          <Box component="span" sx={{ whiteSpace: 'nowrap' }}>
            {words.slice(cut + 1)}
          </Box>
        </span>
      </Box>
    </Tooltip>
  );
}
