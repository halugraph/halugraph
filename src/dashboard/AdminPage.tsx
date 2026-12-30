/**
 * The admin page at `/_/admin/` (spec §13.3): users, usage, running workspaces, host memory and disk, the ACL as
 * loaded, the audit log. Admins can end a user's sessions and stop a workspace — never open anyone's dashboard,
 * project UI, terminals or files (no links into users). Destructive actions are CLI-only on the host.
 *
 * *(spec §13.13 Access and takedown)* **Published sites** (while the site has a publish domain; the route 404s
 * otherwise and the card stays away): every site and quarantined snapshot with owner, size, state and host changes; the
 * totals, `data_dir`'s free disk and inodes, the store's state (damaged → its fix); **Unpublish** (a reason, the
 * snapshot quarantined for 30 days) and **Block publishing** / **Unblock**. Published URLs are public, so they are links
 * (a new tab, `rel="noopener noreferrer"`) — still never a link into a user's dashboard or project.
 *
 * *(featured, spec §13.16 UI: Admin)* While the gateway sends `sites.featured`: the **Featured works** card
 * (`FeaturedCard.tsx`) under Published sites; each Published sites row gets a pin toggle first (`admin-site-pin`: Pin
 * sends the live build it shows, Unpin; named for what it does, no `aria-pressed`; a refused Pin is `aria-disabled`,
 * still focusable, its reason the tooltip and the description), the card's title and the owner's shown name; the
 * **Unpublish** and **Block** confirmations name the pins they remove (`FEATURED_TEXT.adminPinned`; Block lists every
 * pin of the user). An Unpin asks nothing: a toast offers **Undo** (`UndoSnackbar`), which pins the work again at its
 * former position — at most the end of the list — with the build it had approved (`{at, build}`), so Undo never
 * approves a new build; afterwards the focus goes back where the Unpin was (the toggle, or the card's pin).
 * One pin request at a time for the toggles and the card (`pinBusy`); the second click of a double click does nothing —
 * else a double click on Unpin would Pin the live, unapproved build (R4-2).
 *
 * *(halugraph AI, spec §13.17 Dashboard and admin)* While the overview carries `ai` (cloud.yaml has `ai:`): the **halugraph AI**
 * card (`AiCard`, `admin-ai`) — the service running or not answering (`systemctl status halugraph-ai`), on or off with
 * the reason, the model, today's (UTC) totals against `daily_usd_total`, the requests charged as reserved, input above
 * the bound (should stay 0: else report it), Google's last refusal with its time, and where per-user budgets are set; no
 * buttons in this version — and the Users table's **AI today** column (`$0.42 / $5.00`, the requests, "not listening"
 * when the broker does not listen for a running workspace; "—" without a budget). "halugraph AI" is the Section's title,
 * never a `Figure` label: `Figure` upper-cases.
 *
 * *(spec §13.3 Sign-up with a CD-Key)* **CD-Keys** (`CdKeysCard`, `admin-cdkeys`; the route 404s without `signup:` in cloud.yaml
 * and the card stays away): each batch in one line, opened to its keys by number with state, login and time. View only: no key
 * is known here, and keys are made and revoked on the host. The Users table names the key a login signed up with.
 */
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import {
  Alert,
  Box,
  Button,
  Chip,
  CircularProgress,
  Collapse,
  IconButton,
  LinearProgress,
  Link,
  Stack,
  Table,
  TableBody,
  TableCell,
  TableContainer,
  TableHead,
  TableRow,
  TextField,
  Tooltip,
  Typography,
} from '@mui/material';
import ExpandMore from '@mui/icons-material/ExpandMore';
import Refresh from '@mui/icons-material/Refresh';
import PushPinFilled from '@mui/icons-material/PushPin';
import Dns from '@mui/icons-material/DnsOutlined';
import History from '@mui/icons-material/History';
import People from '@mui/icons-material/PeopleOutlined';
import Public from '@mui/icons-material/Public';
import PushPinOutlined from '@mui/icons-material/PushPinOutlined';
import { BRAND, say } from '../ui/brand';
import type { AdminAiOverview, AdminAiRow, AdminCdKeyBatch, AdminCdKeysResponse, AdminFeatured, AdminFeaturedPin, AdminOverviewResponse, AdminPinRequest, AdminSiteBlock, AdminSiteRow, AdminSitesResponse, AdminUserRow, AuditEntry } from '../shared/cloudApi';
import { FEATURED_TEXT } from '../shared/featured';
import { formatUsd, geminiDisplayName } from '../shared/halugraphAi';
import { CloudApiError } from './api';
import { ASSISTANTS_TEXT } from './assistantsText';
import { ConfirmDialog, Header, Page, Section, UsageBar } from './components';
import { useDashEnv } from './env';
import { FEATURED_CARD_TEXT, FeaturedCard, REFUSED_SX, UndoSnackbar, featuredDomain, pinKey, pinRefusal, repeatedClick, type FocusRequest, type PinTarget, type UndoOffer } from './FeaturedCard';
import { formatBytes, formatCount, formatDateTime, formatRelative, safeSiteUrl, siteAddressText, workspaceStatusLabel } from './format';
import { DASH_LABELS } from './labels';
import { usePhone } from './phone/context';
import { PhoneNav, Slot, navSpace, phoneCards, type NavScreen } from './phone/PhoneNav';
import { phoneMain } from './phone/theme';
import { errorText, useToast } from './toast';

const cell = { fontSize: 12.5, py: 0.75, borderColor: 'divider' } as const;
const head = { ...cell, fontWeight: 600, color: 'text.secondary', whiteSpace: 'nowrap' } as const;

function Figure({ label, value, detail }: { label: string; value: string; detail?: string }) {
  return (
    <Box sx={{ minWidth: 120 }}>
      <Typography color="text.secondary" sx={{ fontSize: 11, textTransform: 'uppercase', letterSpacing: '0.05em' }}>
        {label}
      </Typography>
      <Typography sx={{ fontSize: 18, fontWeight: 600 }}>{value}</Typography>
      {detail ? (
        <Typography color="text.secondary" sx={{ fontSize: 11.5 }}>
          {detail}
        </Typography>
      ) : null}
    </Box>
  );
}

function HostCard({ host }: { host: AdminOverviewResponse['host'] }) {
  const ratio = host.budgetBytes > 0 ? host.allocatedBytes / host.budgetBytes : 0;
  return (
    <Section title="Host" testId="host">
      <Stack direction="row" sx={{ flexWrap: 'wrap', columnGap: 3, rowGap: 2 }}>
        <Figure label="Disk free" value={host.diskFreeBytes === null ? 'unknown' : formatBytes(host.diskFreeBytes)} />
        <Figure label="Memory available" value={host.memAvailableBytes === null ? 'unknown' : formatBytes(host.memAvailableBytes)} />
        <Figure label="Load" value={host.loadAvg.map((n) => n.toFixed(2)).join(' · ')} detail="1 · 5 · 15 min" />
        <Figure label="Running workspaces" value={String(host.runningWorkspaces)} />
      </Stack>
      <Box sx={{ mt: 2 }}>
        <Typography sx={{ fontSize: 12.5, mb: 0.5 }}>
          Storage allocated: {formatBytes(host.allocatedBytes)} of {formatBytes(host.budgetBytes)}
        </Typography>
        <LinearProgress variant="determinate" value={Math.min(100, Math.round(ratio * 100))} color={ratio >= 0.95 ? 'error' : ratio >= 0.8 ? 'warning' : 'primary'} aria-label="Storage allocated" sx={{ height: 6, borderRadius: 3 }} />
      </Box>
    </Section>
  );
}

function AclCard({ acl, now }: { acl: AdminOverviewResponse['acl']; now: number }) {
  return (
    <Section title="Access list" testId="acl" actions={<Chip label={acl.ok ? 'Valid' : 'Invalid'} color={acl.ok ? 'success' : 'error'} />}>
      {!acl.ok ? (
        <Alert severity="error" sx={{ mb: 1.5 }}>
          The ACL file is invalid, so every new sign-in is refused (existing sessions keep the last valid list).
          {acl.error ? (
            <Box component="pre" sx={{ m: 0, mt: 0.5, whiteSpace: 'pre-wrap', fontSize: 12 }}>
              {acl.error}
            </Box>
          ) : null}
        </Alert>
      ) : null}
      {acl.accountsProblem ? (
        <Alert severity="error" sx={{ mb: 1.5, overflowWrap: 'anywhere' }}>
          The accounts made with a CD-Key cannot be used, so sign-up and their sign-ins are paused: {acl.accountsProblem}
        </Alert>
      ) : null}
      <Stack spacing={0.5} sx={{ fontSize: 12.5 }}>
        <Typography sx={{ fontSize: 12.5 }}>
          <Box component="span" sx={{ fontFamily: 'monospace' }}>
            {acl.path}
          </Box>{' '}
          · {acl.users} {acl.users === 1 ? 'user' : 'users'}
        </Typography>
        <Tooltip title={formatDateTime(acl.loadedAt)}>
          <Typography color="text.secondary" sx={{ fontSize: 12 }}>
            loaded {formatRelative(acl.loadedAt, now)}
            {acl.sha256 ? ` · sha256 ${acl.sha256.slice(0, 12)}…` : ''}
          </Typography>
        </Tooltip>
        <Typography color="text.secondary" sx={{ fontSize: 12 }}>
          Edit it on the host; it is read again at every sign-in and within 10 s of a change. Check it with <code>halugraph-cloud acl check</code>.
        </Typography>
      </Stack>
    </Section>
  );
}

/** *(halugraph AI)* A user's "AI today" cell: `$0.42 / $5.00`, the requests, and "not listening" when it applies. */
function AiTodayCell({ ai }: { ai: AdminAiRow | undefined }) {
  if (!ai) {
    return (
      <Typography color="text.secondary" sx={{ fontSize: 12 }}>
        —
      </Typography>
    );
  }
  return (
    <>
      <Typography sx={{ fontSize: 12.5, whiteSpace: 'nowrap' }}>{ADMIN_AI_TEXT.row(ai.usedMicroUsd, ai.budgetMicroUsd)}</Typography>
      <Typography color="text.secondary" sx={{ fontSize: 11.5, whiteSpace: 'nowrap' }}>
        {ADMIN_AI_TEXT.requests(ai.requests)}
        {ai.listening === false ? (
          <Tooltip title={ADMIN_AI_TEXT.notListeningHint}>
            <Box component="span" sx={{ color: 'warning.main' }}>
              {` · ${ADMIN_AI_TEXT.notListening}`}
            </Box>
          </Tooltip>
        ) : null}
      </Typography>
    </>
  );
}

function UsersCard({ users, now, ai, onStop, onEndSessions }: { users: AdminUserRow[]; now: number; ai: boolean; onStop: (u: AdminUserRow) => void; onEndSessions: (u: AdminUserRow) => void }) {
  return (
    <Section title="Users" subtitle={`${users.length}`} testId="users">
      <TableContainer sx={{ mx: -2, width: 'auto', overflowX: 'auto' }}>
        <Table size="small" aria-label="Users" sx={{ minWidth: ai ? 940 : 820 }}>
          <TableHead>
            <TableRow>
              <TableCell sx={head}>User</TableCell>
              <TableCell sx={head}>Workspace</TableCell>
              <TableCell sx={{ ...head, minWidth: 180 }}>Storage</TableCell>
              {ai ? <TableCell sx={head}>{ADMIN_AI_TEXT.column}</TableCell> : null}
              <TableCell sx={head} align="right">
                Projects
              </TableCell>
              <TableCell sx={head}>Last sign-in</TableCell>
              <TableCell sx={head} align="right">
                Actions
              </TableCell>
            </TableRow>
          </TableHead>
          <TableBody>
            {users.map((u) => {
              const stopped = u.workspace.status === 'stopped' || u.workspace.status === 'failed';
              return (
                <TableRow key={u.id} data-testid="admin-user" data-login={u.login}>
                  <TableCell sx={cell}>
                    <Stack direction="row" spacing={0.75} sx={{ alignItems: 'center', flexWrap: 'wrap' }}>
                      <Typography sx={{ fontSize: 13, fontWeight: 600 }}>{u.login}</Typography>
                      {u.role === 'admin' ? <Chip label="admin" color="secondary" variant="outlined" sx={{ height: 18, fontSize: 11 }} /> : null}
                      {!u.inAcl ? <Chip label="not in the ACL" color="warning" variant="outlined" sx={{ height: 18, fontSize: 11 }} /> : null}
                    </Stack>
                    <Typography color="text.secondary" sx={{ fontSize: 11.5 }}>
                      id {u.id}
                    </Typography>
                    {u.cdKey ? (
                      <Typography color="text.secondary" sx={{ fontSize: 11.5 }}>
                        CD-Key {u.cdKey.batch} #{u.cdKey.n}
                      </Typography>
                    ) : null}
                    {u.assistants ? (
                      <Typography color="text.secondary" data-testid="admin-user-assistants" sx={{ fontSize: 11.5 }}>
                        {plural(u.assistants, 'connected assistant')}
                      </Typography>
                    ) : null}
                  </TableCell>
                  <TableCell data-label="Workspace" sx={cell}>
                    <Typography sx={{ fontSize: 12.5 }}>{workspaceStatusLabel(u.workspace)}</Typography>
                    {u.workspace.version ? (
                      <Typography color="text.secondary" sx={{ fontSize: 11.5 }}>
                        {u.workspace.version}
                        {u.workspace.outdated ? ' (outdated)' : ''}
                      </Typography>
                    ) : null}
                  </TableCell>
                  <TableCell data-label="Storage" sx={cell}>{u.usage ? <UsageBar usage={u.usage} label={`Storage of ${u.login}`} dense /> : <Typography color="text.secondary" sx={{ fontSize: 12 }}>—</Typography>}</TableCell>
                  {ai ? (
                    <TableCell data-label={ADMIN_AI_TEXT.column} sx={cell} data-testid="admin-user-ai">
                      <AiTodayCell ai={u.ai} />
                    </TableCell>
                  ) : null}
                  <TableCell data-label="Projects" sx={cell} align="right">
                    {u.projects}
                  </TableCell>
                  <TableCell data-label="Last sign-in" sx={cell}>{u.lastLoginAt ? <Tooltip title={formatDateTime(u.lastLoginAt)}><span>{formatRelative(u.lastLoginAt, now)}</span></Tooltip> : '—'}</TableCell>
                  <TableCell sx={{ ...cell, whiteSpace: 'nowrap' }} align="right">
                    <Button size="small" aria-label={`Stop workspace of ${u.login}`} disabled={stopped || u.workspace.status === 'stopping'} onClick={() => onStop(u)}>
                      Stop
                    </Button>
                    <Button size="small" color="error" aria-label={`End sessions of ${u.login}`} onClick={() => onEndSessions(u)}>
                      End sessions
                    </Button>
                  </TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      </TableContainer>
    </Section>
  );
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** *(halugraph AI, spec §13.17 Dashboard and admin)* The admin page's halugraph AI words. */
export const ADMIN_AI_TEXT = {
  barLabel: say('halugraph AI used today, all users'),
  column: 'AI today',
  row: (usedMicroUsd: number, budgetMicroUsd: number) => `${formatUsd(usedMicroUsd)} / ${formatUsd(budgetMicroUsd)}`,
  requests: (n: number) => plural(n, 'request'),
  notListening: 'not listening',
  notListeningHint: say("halugraph AI does not listen on this workspace's socket: its next start brings it back (journalctl -u halugraph-ai says why)."),
  running: 'Service running',
  unreachable: 'Service does not answer',
  unreachableHow: 'systemctl status halugraph-ai',
  on: 'On',
  offChip: 'Off',
  off: (reason?: string) => (reason ? `Off: ${reason}` : 'Off'),
  today: (o: AdminAiOverview) => `Today (UTC): ${formatUsd(o.usedMicroUsd)} of ${formatUsd(o.budgetMicroUsd)} · ${plural(o.requests, 'request')} · ${plural(o.users, 'user')}`,
  /** Above the lines per model: what was used, not what can be chosen. */
  byModel: 'By model today (UTC):',
  model: (m: NonNullable<AdminAiOverview['models']>[number]) => `${geminiDisplayName(m.model)} · thinking ${m.thinking} · ${formatUsd(m.usedMicroUsd)} · ${plural(m.requests, 'request')}`,
  charged: (o: AdminAiOverview) => `Charged as reserved: ${plural(o.chargedAsReserved.requests, 'request')}, ${formatUsd(o.chargedAsReserved.microUsd)}`,
  chargedHint: "Requests that ended before Google's finish (Esc, a restart, a dropped connection) are charged their input and the whole output allowance.",
  aboveBound: (n: number) => `Input above the bound: ${n}`,
  belowActual: say("Google billed more input than halugraph AI's bound: report it."),
  upstream: (when: string, text: string) => `Google, ${when}: ${text}`,
} as const;

/**
 * *(halugraph AI, spec §13.17 Dashboard and admin)* The broker's state and today's totals. Its title is the Section's ("halugraph
 * AI"), never a `Figure` label (it upper-cases). No buttons in this version.
 */
function AiCard({ ai, now }: { ai: AdminAiOverview; now: number }) {
  const value = ai.budgetMicroUsd > 0 ? Math.min(100, (ai.usedMicroUsd * 100) / ai.budgetMicroUsd) : 0;
  const running = ai.service === 'running';
  const line = { fontSize: 12.5 } as const;
  return (
    <Section
      title={BRAND.aiName}
      subtitle={ai.day}
      testId="admin-ai"
      data-service={ai.service}
      data-on={String(ai.on)}
      actions={<Chip label={ai.on ? ADMIN_AI_TEXT.on : ADMIN_AI_TEXT.offChip} color={ai.on ? 'success' : 'warning'} variant={ai.on ? 'filled' : 'outlined'} />}
    >
      <Stack spacing={0.75} sx={{ maxWidth: 760 }}>
        <Typography sx={{ ...line, color: running ? 'text.primary' : 'error.main' }}>
          {running ? (
            ADMIN_AI_TEXT.running
          ) : (
            <>
              {ADMIN_AI_TEXT.unreachable} (<code>{ADMIN_AI_TEXT.unreachableHow}</code>)
            </>
          )}
        </Typography>
        {/* not answering: the reason is that, and the totals are unknown (the gateway sends 0) */}
        {running && !ai.on ? (
          <Alert severity="warning" sx={{ '& .MuiAlert-message': { minWidth: 0, overflowWrap: 'anywhere' } }}>
            {ADMIN_AI_TEXT.off(ai.reason)}
          </Alert>
        ) : null}
        {running && ai.models !== undefined && ai.models.length > 1 ? (
          <Box data-testid="admin-ai-models">
            <Typography sx={line}>{ADMIN_AI_TEXT.byModel}</Typography>
            <Box component="ul" sx={{ m: 0, pl: 2.25 }}>
              {ai.models.map((m) => (
                <Typography key={m.model} component="li" sx={line}>
                  {ADMIN_AI_TEXT.model(m)}
                </Typography>
              ))}
            </Box>
          </Box>
        ) : (
          <Typography sx={line}>
            Model: <code>{ai.model}</code> ({geminiDisplayName(ai.model)})
          </Typography>
        )}
        {running ? (
          <>
            <Box>
              <Typography sx={line}>{ADMIN_AI_TEXT.today(ai)}</Typography>
              <LinearProgress
                variant="determinate"
                value={value}
                color={value >= 95 ? 'error' : value >= 80 ? 'warning' : 'primary'}
                aria-label={ADMIN_AI_TEXT.barLabel}
                aria-valuetext={`${formatUsd(ai.usedMicroUsd)} of ${formatUsd(ai.budgetMicroUsd)}`}
                sx={{ mt: 0.5, height: 6, borderRadius: 3 }}
              />
            </Box>
            <Tooltip title={ADMIN_AI_TEXT.chargedHint}>
              <Typography sx={{ ...line, alignSelf: 'flex-start' }}>{ADMIN_AI_TEXT.charged(ai)}</Typography>
            </Tooltip>
            <Typography sx={{ ...line, color: ai.estimateBelowActual > 0 ? 'warning.main' : 'text.primary' }}>
              {ADMIN_AI_TEXT.aboveBound(ai.estimateBelowActual)}
              {ai.estimateBelowActual > 0 ? ` — ${ADMIN_AI_TEXT.belowActual}` : ''}
            </Typography>
          </>
        ) : null}
        {ai.upstreamProblem ? (
          <Alert severity="warning" sx={{ '& .MuiAlert-message': { minWidth: 0, overflowWrap: 'anywhere' } }}>
            <Tooltip title={formatDateTime(ai.upstreamProblem.at)}>
              <span>{ADMIN_AI_TEXT.upstream(formatRelative(ai.upstreamProblem.at, now), ai.upstreamProblem.text)}</span>
            </Tooltip>
          </Alert>
        ) : null}
        <Typography color="text.secondary" sx={{ fontSize: 12 }}>
          Per-user budgets: cloud.yaml <code>ai.daily_usd_per_user</code>, or the ACL's <code>ai_daily_usd</code> (0 = off for that user, <code>default</code> = the default).
        </Typography>
      </Stack>
    </Section>
  );
}

/** *(spec §13.3 Sign-up with a CD-Key)* The CD-Keys card's words. */
export const ADMIN_CDKEYS_TEXT = {
  title: 'CD-Keys',
  open: 'Sign-up open',
  closed: 'Sign-up closed',
  nothing: 'No CD-Keys yet.',
  problem: (text: string) => `The CD-Keys cannot be read, so sign-up is paused: ${text}`,
  /** "friends-1 · friends · 23 of 100 used · made 2026-12-29" (UTC days, as `cdkeys create --expires` takes them). */
  batch: (b: AdminCdKeyBatch, now: number) => {
    const count = (state: string) => b.keys.filter((k) => k.state === state).length;
    const revoked = count('revoked');
    return [
      b.id,
      b.note,
      `${count('used')} of ${b.keys.length} used`,
      ...(revoked > 0 ? [`${revoked} revoked`] : []),
      `made ${b.createdAt.slice(0, 10)}`,
      ...(b.expiresAt ? [`${now > Date.parse(b.expiresAt) ? 'expired' : 'expires'} ${b.expiresAt.slice(0, 10)}`] : []),
    ].join(' · ');
  },
  keysOf: (id: string) => `Keys of ${id}`,
} as const;

const KEY_COLOR = { unused: 'default', used: 'success', revoked: 'error', expired: 'warning' } as const;

/** One batch: its line, opened to the table of its keys. */
function CdKeyBatch({ batch: b, now }: { batch: AdminCdKeyBatch; now: number }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  return (
    <Box data-testid="admin-cdkey-batch" data-batch={b.id}>
      <Button
        color="inherit"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        onClick={() => setOpen((v) => !v)}
        startIcon={<ExpandMore fontSize="small" sx={{ transform: open ? 'none' : 'rotate(-90deg)', transition: 'transform 120ms' }} />}
        sx={{ justifyContent: 'flex-start', textAlign: 'left', textTransform: 'none', fontWeight: 400, fontSize: 12.5, width: '100%', overflowWrap: 'anywhere' }}
      >
        {ADMIN_CDKEYS_TEXT.batch(b, now)}
      </Button>
      <Collapse in={open} timeout={120} unmountOnExit>
        <TableContainer id={id} tabIndex={0} sx={{ maxHeight: 360, overflow: 'auto', mb: 1 }}>
          <Table size="small" stickyHeader data-compact="" aria-label={ADMIN_CDKEYS_TEXT.keysOf(b.id)}>
            <TableHead>
              <TableRow>
                <TableCell sx={head}>#</TableCell>
                <TableCell sx={head}>State</TableCell>
                <TableCell sx={head}>Used by</TableCell>
                <TableCell sx={head}>When</TableCell>
              </TableRow>
            </TableHead>
            <TableBody>
              {b.keys.map((k) => (
                <TableRow key={k.n} data-testid="admin-cdkey">
                  <TableCell sx={cell}>{k.n}</TableCell>
                  <TableCell sx={cell}>
                    <Chip label={k.state} color={KEY_COLOR[k.state] ?? 'default'} variant="outlined" sx={{ height: 18, fontSize: 11 }} />
                  </TableCell>
                  <TableCell sx={{ ...cell, overflowWrap: 'anywhere' }}>{k.login ?? '—'}</TableCell>
                  <TableCell sx={{ ...cell, whiteSpace: 'nowrap' }}>
                    {k.usedAt ? (
                      <Tooltip title={formatDateTime(k.usedAt)}>
                        <span>{formatRelative(k.usedAt, now)}</span>
                      </Tooltip>
                    ) : (
                      '—'
                    )}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </TableContainer>
      </Collapse>
    </Box>
  );
}

/** *(spec §13.3 Sign-up with a CD-Key)* The site's CD-Keys by batch and number. No buttons but the ones that open a batch. */
function CdKeysCard({ data, now }: { data: AdminCdKeysResponse; now: number }) {
  return (
    <Section
      title={ADMIN_CDKEYS_TEXT.title}
      testId="admin-cdkeys"
      actions={<Chip label={data.open ? ADMIN_CDKEYS_TEXT.open : ADMIN_CDKEYS_TEXT.closed} color={data.open ? 'success' : 'default'} variant="outlined" />}
    >
      {data.problem ? (
        <Alert severity="error" sx={{ mb: 1.5, overflowWrap: 'anywhere' }}>
          {ADMIN_CDKEYS_TEXT.problem(data.problem)}
        </Alert>
      ) : data.batches.length === 0 ? (
        <Typography color="text.secondary" sx={{ fontSize: 13, py: 1 }}>
          {ADMIN_CDKEYS_TEXT.nothing}
        </Typography>
      ) : (
        <Stack spacing={0.25}>
          {data.batches.map((b) => (
            <CdKeyBatch key={b.id} batch={b} now={now} />
          ))}
        </Stack>
      )}
      <Typography color="text.secondary" sx={{ fontSize: 12, mt: 1 }}>
        Keys are made and revoked on the host with <code>halugraph-cloud cdkeys</code>{say('. halugraph keeps no copy of them, so none can be shown.')}
      </Typography>
    </Section>
  );
}

/** *(spec §13.13)* The admin page's Published sites words. */
export const ADMIN_SITES_TEXT = {
  state: {
    served: 'served',
    access: 'access removed',
    login: "login can't publish",
    'not-allowed': 'not allowed',
    blocked: 'blocked',
    'project-gone': 'project gone',
  } satisfies Record<Exclude<AdminSiteRow['state'], 'quarantined'>, string>,
  quarantined: (until: string) => `taken down until ${until}`,
  was: (login: string) => `was ${login}`,
  damaged:
    "The published sites' storage is damaged (cloud-sites-damaged): no site is served and publishing is refused, and nothing under sites/ is deleted until it is repaired. Restore index.json, or run halugraph-cloud sites rebuild-index on the host (see the operator runbook).",
  nothing: 'Nothing is published.',
  unpublish: "It stops working at once and is kept for 30 days as evidence. The owner's project is not changed.",
  block: 'All their published sites go offline and they cannot publish until you unblock them.',
  reason: 'Reason (optional; kept in the audit log)',
} as const;

const STATE_COLOR: Record<AdminSiteRow['state'], 'success' | 'warning' | 'error' | 'default'> = {
  served: 'success',
  access: 'warning',
  login: 'warning',
  'not-allowed': 'warning',
  blocked: 'error',
  'project-gone': 'default',
  quarantined: 'error',
};

/** The local date of an ISO time ("2026-10-31"). */
const dateOf = (iso: string) => formatDateTime(iso).slice(0, 10);

function siteStateText(r: AdminSiteRow): string {
  return r.state === 'quarantined' ? ADMIN_SITES_TEXT.quarantined(r.quarantinedUntil ? dateOf(r.quarantinedUntil) : '?') : ADMIN_SITES_TEXT.state[r.state];
}

/**
 * *(featured)* A Published sites row's pin button: **Unpin** while pinned; else **Pin**, or — refused — off but focusable
 * (`aria-disabled`) with the refusal as its tooltip and description (R4-9). Named for what it does, so no `aria-pressed`
 * (a toggle's name must not change with its state). One element for both, so the focus stays on it (R4-4); the second
 * click of a double click does nothing (R4-2).
 */
function PinToggle({ row: r, featured, onPin, onUnpin }: { row: AdminSiteRow; featured: AdminFeatured; onPin: (r: AdminSiteRow) => void; onUnpin: (r: AdminSiteRow) => void }) {
  const { phone } = usePhone();
  const why = useId();
  const pinned = r.featured !== undefined;
  const refusal = pinned ? null : pinRefusal(r, featured);
  const off = refusal !== null;
  const label = `${pinned ? DASH_LABELS.unpin : DASH_LABELS.pin} ${r.login}/${r.slug}`;
  return (
    <>
      {/* a tap shows it on a phone: only what the press does not do itself */}
      <Tooltip title={refusal ?? (phone ? '' : label)}>
        <IconButton
          size="small"
          color={pinned ? 'primary' : 'default'}
          data-testid="admin-site-pin"
          aria-label={label}
          aria-disabled={off || undefined}
          aria-describedby={off ? why : undefined}
          disableRipple={off}
          sx={off ? REFUSED_SX : undefined}
          onClick={(e) => {
            if (off || repeatedClick(e)) return;
            if (pinned) onUnpin(r);
            else onPin(r);
          }}
        >
          {pinned ? <PushPinFilled fontSize="small" /> : <PushPinOutlined fontSize="small" />}
        </IconButton>
      </Tooltip>
      {off ? (
        <span id={why} hidden>
          {refusal}
        </span>
      ) : null}
    </>
  );
}

function SitesCard({
  data,
  now,
  onUnpublish,
  onBlock,
  onUnblock,
  onPin,
  onUnpin,
}: {
  data: AdminSitesResponse;
  now: number;
  onUnpublish: (r: AdminSiteRow) => void;
  onBlock: (r: AdminSiteRow) => void;
  onUnblock: (b: AdminSiteBlock) => void;
  /** *(featured)* The row's pin toggle (only while the gateway sends `featured`). */
  onPin: (r: AdminSiteRow) => void;
  onUnpin: (r: AdminSiteRow) => void;
}) {
  const blocked = new Set(data.blocks.map((b) => b.userId));
  const featured = data.featured;
  return (
    <Section title={DASH_LABELS.publishedSites} subtitle={`${data.sites.length}`} testId="admin-sites">
      {data.storage === 'damaged' ? (
        <Alert severity="error" sx={{ mb: 1.5 }}>
          {ADMIN_SITES_TEXT.damaged}
        </Alert>
      ) : null}
      <Stack direction="row" sx={{ flexWrap: 'wrap', columnGap: 3, rowGap: 2, mb: 1.5 }}>
        <Figure label="Published" value={formatBytes(data.totalBytes)} />
        <Figure label="Quarantined" value={formatBytes(data.quarantinedBytes)} />
        <Figure label="Disk free" value={data.diskFreeBytes === null ? 'unknown' : formatBytes(data.diskFreeBytes)} detail="data_dir" />
        <Figure label="Free inodes" value={data.diskFreeInodes === null ? 'unknown' : formatCount(data.diskFreeInodes)} />
      </Stack>
      {data.sites.length === 0 ? (
        <Typography color="text.secondary" sx={{ fontSize: 13, py: 1 }}>
          {ADMIN_SITES_TEXT.nothing}
        </Typography>
      ) : (
        <TableContainer sx={{ mx: -2, width: 'auto', overflowX: 'auto' }}>
          <Table size="small" aria-label="Published sites" sx={{ minWidth: featured ? 1100 : 900 }}>
            <TableHead>
              <TableRow>
                {featured ? (
                  <TableCell sx={{ ...head, width: 44 }}>{DASH_LABELS.pin}</TableCell>
                ) : null}
                <TableCell sx={head}>Site</TableCell>
                <TableCell sx={head}>Owner</TableCell>
                <TableCell sx={head} align="right">
                  Size
                </TableCell>
                <TableCell sx={head} align="right">
                  Files
                </TableCell>
                <TableCell sx={head}>Published</TableCell>
                <TableCell sx={head}>Default</TableCell>
                <TableCell sx={head}>State</TableCell>
                <TableCell sx={head} align="right">
                  Actions
                </TableCell>
              </TableRow>
            </TableHead>
            <TableBody>
              {data.sites.map((r) => {
                const url = safeSiteUrl(r.url);
                return (
                  <TableRow key={`${r.userId}-${r.projectId}-${r.state}`} data-testid="admin-site" data-slug={r.slug} data-login={r.login}>
                    {featured ? <TableCell sx={{ ...cell, px: 0.5 }}>{r.state !== 'quarantined' ? <PinToggle row={r} featured={featured} onPin={onPin} onUnpin={onUnpin} /> : null}</TableCell> : null}
                    <TableCell sx={{ ...cell, maxWidth: 320 }}>
                      {r.title ? (
                        <Typography sx={{ fontSize: 13, fontWeight: 600, overflowWrap: 'anywhere' }}>
                          <bdi>{r.title}</bdi>
                        </Typography>
                      ) : null}
                      {url ? (
                        <Link href={url} target="_blank" rel="noopener noreferrer" underline="hover" data-thumb="" sx={{ fontFamily: 'monospace', fontSize: 12.5, overflowWrap: 'anywhere' }}>
                          {siteAddressText(url)}
                        </Link>
                      ) : (
                        <Typography sx={{ fontFamily: 'monospace', fontSize: 12.5, overflowWrap: 'anywhere' }}>{r.slug}</Typography>
                      )}
                      <Typography color="text.secondary" sx={{ fontSize: 11.5 }}>
                        build {r.compile}
                      </Typography>
                    </TableCell>
                    <TableCell data-label="Owner" sx={{ ...cell, maxWidth: 220 }}>
                      <Typography sx={{ fontSize: 13, fontWeight: 600 }}>{r.login}</Typography>
                      {r.artist && r.artist.toLowerCase() !== r.login.toLowerCase() ? (
                        <Typography sx={{ fontSize: 12, overflowWrap: 'anywhere' }}>
                          <bdi>{r.artist}</bdi>
                        </Typography>
                      ) : null}
                      {r.previousLogin ? (
                        <Typography color="text.secondary" sx={{ fontSize: 11.5 }}>
                          {ADMIN_SITES_TEXT.was(r.previousLogin)}
                        </Typography>
                      ) : null}
                    </TableCell>
                    <TableCell data-label="Size" sx={{ ...cell, whiteSpace: 'nowrap' }} align="right">
                      {formatBytes(r.bytes)}
                    </TableCell>
                    <TableCell data-label="Files" sx={cell} align="right">
                      {r.files}
                    </TableCell>
                    <TableCell data-label="Published" sx={{ ...cell, whiteSpace: 'nowrap' }}>
                      <Tooltip title={formatDateTime(r.publishedAt)}>
                        <span>{formatRelative(r.publishedAt, now)}</span>
                      </Tooltip>
                    </TableCell>
                    <TableCell data-label={r.isDefault ? 'Default' : undefined} sx={cell}>{r.isDefault ? <Chip label="default" color="primary" variant="outlined" sx={{ height: 18, fontSize: 11 }} /> : null}</TableCell>
                    <TableCell data-label="State" sx={{ ...cell, whiteSpace: 'nowrap' }}>
                      <Chip label={siteStateText(r)} color={STATE_COLOR[r.state] ?? 'default'} variant="outlined" sx={{ height: 18, fontSize: 11 }} />
                    </TableCell>
                    <TableCell sx={{ ...cell, whiteSpace: 'nowrap' }} align="right">
                      {r.state !== 'quarantined' ? (
                        <Button size="small" color="error" data-testid="admin-site-unpublish" aria-label={`Unpublish ${r.login}/${r.slug}`} onClick={() => onUnpublish(r)}>
                          Unpublish
                        </Button>
                      ) : null}
                      {!blocked.has(r.userId) ? (
                        <Button size="small" data-testid="admin-site-block" aria-label={`${DASH_LABELS.blockPublishing} of ${r.login}`} onClick={() => onBlock(r)}>
                          {DASH_LABELS.blockPublishing}
                        </Button>
                      ) : null}
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        </TableContainer>
      )}
      {data.blocks.length > 0 ? (
        <Box data-testid="admin-site-blocks" sx={{ mt: 1.5 }}>
          <Typography sx={{ fontSize: 12.5, fontWeight: 600, mb: 0.5 }}>Blocked from publishing</Typography>
          <Stack spacing={0.5}>
            {data.blocks.map((b) => (
              <Stack key={b.userId} direction="row" spacing={1} sx={{ alignItems: 'center' }}>
                <Typography sx={{ fontSize: 12.5, flex: 1, minWidth: 0, overflowWrap: 'anywhere' }}>
                  <strong>{b.login}</strong>
                  <Box component="span" sx={{ color: 'text.secondary' }}>
                    {` — by ${b.by}, `}
                    <Tooltip title={formatDateTime(b.at)}>
                      <span>{formatRelative(b.at, now)}</span>
                    </Tooltip>
                    {b.reason ? `: ${b.reason}` : ''}
                  </Box>
                </Typography>
                <Button size="small" data-testid="admin-site-block" aria-label={`${DASH_LABELS.unblockPublishing} ${b.login}`} onClick={() => onUnblock(b)}>
                  {DASH_LABELS.unblockPublishing}
                </Button>
              </Stack>
            ))}
          </Stack>
        </Box>
      ) : null}
    </Section>
  );
}

const RESULT_COLOR = { ok: 'success', refused: 'warning', failed: 'error' } as const;

function AuditCard({ entries, hasMore, loading, onMore, onRefresh, now }: { entries: AuditEntry[]; hasMore: boolean; loading: boolean; onMore: () => void; onRefresh: () => void; now: number }) {
  return (
    <Section
      title="Audit log"
      subtitle="newest first"
      testId="audit"
      actions={
        <Button size="small" startIcon={<Refresh fontSize="small" />} onClick={onRefresh} disabled={loading}>
          Refresh
        </Button>
      }
    >
      <TableContainer sx={{ mx: -2, width: 'auto', overflowX: 'auto' }}>
        <Table size="small" aria-label="Audit log" sx={{ minWidth: 760 }}>
          <TableHead>
            <TableRow>
              <TableCell sx={head}>Time</TableCell>
              <TableCell sx={head}>Event</TableCell>
              <TableCell sx={head}>Actor</TableCell>
              <TableCell sx={head}>Target</TableCell>
              <TableCell sx={head}>Result</TableCell>
              <TableCell sx={head}>Address</TableCell>
            </TableRow>
          </TableHead>
          <TableBody>
            {entries.map((e, i) => (
              <TableRow key={`${e.ts}-${e.prev}-${i}`} data-testid="audit-row">
                <TableCell data-label="Time" sx={{ ...cell, whiteSpace: 'nowrap' }}>
                  <Tooltip title={formatRelative(e.ts, now)}>
                    <span>{formatDateTime(e.ts)}</span>
                  </Tooltip>
                </TableCell>
                <TableCell data-label="Event" sx={{ ...cell, fontFamily: 'monospace' }}>{e.event}</TableCell>
                <TableCell data-label="Actor" sx={cell}>{e.actor ? e.actor.login : '—'}</TableCell>
                <TableCell data-label={e.target ? 'Target' : undefined} sx={cell}>{e.target ?? ''}</TableCell>
                <TableCell data-label="Result" sx={cell}>
                  <Chip label={e.result} color={RESULT_COLOR[e.result] ?? 'default'} variant="outlined" sx={{ height: 18, fontSize: 11 }} />
                  {e.reason ? (
                    <Typography component="span" color="text.secondary" sx={{ fontSize: 11.5, ml: 0.75 }}>
                      {e.reason}
                    </Typography>
                  ) : null}
                </TableCell>
                <TableCell data-label={e.ip ? 'Address' : undefined} sx={{ ...cell, fontFamily: 'monospace', fontSize: 11.5 }}>{e.ip ?? ''}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </TableContainer>
      {entries.length === 0 && !loading ? (
        <Typography color="text.secondary" sx={{ fontSize: 13, py: 1 }}>
          Nothing logged yet.
        </Typography>
      ) : null}
      {hasMore ? (
        <Box sx={{ textAlign: 'center', pt: 1.5 }}>
          <Button size="small" variant="outlined" onClick={onMore} disabled={loading}>
            Load older
          </Button>
        </Box>
      ) : null}
    </Section>
  );
}

type Pending = { kind: 'stop' | 'end'; user: AdminUserRow } | { kind: 'unpublish' | 'block'; site: AdminSiteRow } | null;

/** *(featured)* What an Unpin removed, for its Undo: the former position and the build it had approved. */
type Unpinned = PinTarget & { position: number; approvedCompile: string };

/** The focus is lost: on the body (its element was removed or turned off), or nowhere. */
const focusLost = () => !document.activeElement || document.activeElement === document.body;

/**
 * *(featured, spec §13.16)* The pins an admin Unpublish (one work) or Block (every work of the user) removes, as the
 * confirmation names them: "Pinned at place N on <d> — this unpins it; …" (N = the pin's position, the number the
 * Featured works card shows).
 */
function PinnedSentences({ data, site, all }: { data: AdminSitesResponse | null; site: AdminSiteRow; all: boolean }) {
  const f = data?.featured;
  if (!f) return null;
  const d = featuredDomain(f);
  const rows = all ? data.sites.filter((r) => r.userId === site.userId && r.featured !== undefined) : site.featured !== undefined ? [site] : [];
  if (rows.length === 0) return null;
  if (!all) return <Typography sx={{ fontSize: 13, mb: 1.5 }}>{FEATURED_TEXT.adminPinned(site.featured!, d)}</Typography>;
  return (
    <Box component="ul" data-testid="admin-confirm-pins" sx={{ m: 0, mb: 1.5, pl: 2.5, fontSize: 13 }}>
      {rows.map((r) => (
        <li key={r.projectId}>{`${r.slug}: ${FEATURED_TEXT.adminPinned(r.featured!, d)}`}</li>
      ))}
    </Box>
  );
}

/** *(mobile first)* The phone form's screens. */
const ADMIN_SCREENS = { host: 'Host', users: 'Users', sites: 'Sites', log: 'Audit log' } as const;
type AdminScreen = keyof typeof ADMIN_SCREENS;
/** The cards by the screen they are on in the phone form. */
const SCREEN_OF = { host: 'host', acl: 'host', ai: 'host', note: 'host', users: 'users', cdKeys: 'users', featured: 'sites', sites: 'sites', audit: 'log' } as const satisfies Record<string, AdminScreen>;
type AdminCard = keyof typeof SCREEN_OF;
const DESKTOP_ORDER: readonly AdminCard[] = ['host', 'acl', 'ai', 'users', 'cdKeys', 'sites', 'featured', 'audit', 'note'];
const PHONE_ORDER: readonly AdminCard[] = ['host', 'acl', 'ai', 'note', 'users', 'cdKeys', 'featured', 'sites', 'audit'];

export function AdminPage() {
  const env = useDashEnv();
  const { phone } = usePhone();
  const [screen, setScreen] = useState<AdminScreen>('host');
  const { api } = env;
  const { toast, toastError } = useToast();
  const [overview, setOverview] = useState<AdminOverviewResponse | null>(null);
  const [error, setError] = useState<{ status: number; message: string; hint?: string } | null>(null);
  const [selfLogin, setSelfLogin] = useState<string | null>(null);
  const [audit, setAudit] = useState<AuditEntry[]>([]);
  const [next, setNext] = useState<string | undefined>(undefined);
  const [auditLoading, setAuditLoading] = useState(false);
  const [pending, setPending] = useState<Pending>(null);
  const [reason, setReason] = useState('');
  const [signedOut, setSignedOut] = useState(false);
  /** *(spec §13.13)* null until loaded, or while publishing is off (`sitesOff`). */
  const [sites, setSites] = useState<AdminSitesResponse | null>(null);
  const [sitesOff, setSitesOff] = useState(false);
  const [sitesError, setSitesError] = useState<string | null>(null);
  /** *(spec §13.3)* null until loaded, or without `signup:` (`cdKeysOff`). */
  const [cdKeys, setCdKeys] = useState<AdminCdKeysResponse | null>(null);
  const [cdKeysOff, setCdKeysOff] = useState(false);
  const [cdKeysError, setCdKeysError] = useState<string | null>(null);
  /** *(featured)* The toast with Undo after an Unpin. */
  const [undo, setUndo] = useState<UndoOffer | null>(null);
  const undoKey = useRef(0);
  /** *(featured)* One pin request at a time, from the card or the Published sites toggles. */
  const pinBusy = useRef(false);
  /** *(featured)* After Undo: the card focuses the pin's Unpin again. */
  const [pinFocus, setPinFocus] = useState<FocusRequest | null>(null);
  const focusSeq = useRef(0);
  const sitesNow = useRef<AdminSitesResponse | null>(null);
  sitesNow.current = sites;
  const alive = useRef(true);

  useEffect(() => {
    alive.current = true;
    document.title = `Admin — ${BRAND.name}`;
    return () => {
      alive.current = false;
    };
  }, []);

  const fail = useCallback(
    (e: unknown, what?: string) => {
      if (e instanceof CloudApiError && e.signedOut) setSignedOut(true);
      else toastError(e, what);
    },
    [toastError],
  );

  const loadOverview = useCallback(async () => {
    try {
      const o = await api.adminOverview();
      if (!alive.current) return;
      setOverview(o);
      setError(null);
    } catch (e) {
      if (e instanceof CloudApiError && e.signedOut) setSignedOut(true);
      else {
        const t = errorText(e);
        if (t) setError({ status: e instanceof CloudApiError ? e.status : 0, ...t });
      }
    }
  }, [api]);

  const loadSites = useCallback(async () => {
    try {
      const s = await api.adminSites();
      if (!alive.current) return;
      setSites(s);
      setSitesOff(false);
      setSitesError(null);
    } catch (e) {
      if (!alive.current) return;
      if (e instanceof CloudApiError && e.signedOut) setSignedOut(true);
      else if (e instanceof CloudApiError && e.status === 404) setSitesOff(true); // no publish domain: no card
      else setSitesError(errorText(e)?.message ?? null);
    }
  }, [api]);

  const loadCdKeys = useCallback(async () => {
    try {
      const k = await api.adminCdKeys();
      if (!alive.current) return;
      setCdKeys(k);
      setCdKeysError(null);
    } catch (e) {
      if (!alive.current) return;
      if (e instanceof CloudApiError && e.signedOut) setSignedOut(true);
      else if (e instanceof CloudApiError && e.status === 404) setCdKeysOff(true); // no signup: no card
      else setCdKeysError(errorText(e)?.message ?? null);
    }
  }, [api]);

  const loadAudit = useCallback(
    async (before?: string) => {
      setAuditLoading(true);
      try {
        const page = await api.adminAudit(before);
        if (!alive.current) return;
        setAudit((list) => (before === undefined ? page.entries : [...list, ...page.entries]));
        setNext(page.next);
      } catch (e) {
        fail(e, 'Could not read the audit log');
      } finally {
        if (alive.current) setAuditLoading(false);
      }
    },
    [api, fail],
  );

  useEffect(() => {
    void loadOverview();
    void loadSites();
    void loadCdKeys();
    void loadAudit();
    api.me().then(
      (m) => alive.current && setSelfLogin(m.user.login),
      () => {},
    );
  }, [api, loadOverview, loadSites, loadCdKeys, loadAudit]);

  useEffect(() => {
    if (env.refreshIntervalMs <= 0) return;
    const t = setInterval(() => {
      if (document.visibilityState !== 'hidden') {
        void loadOverview();
        if (!sitesOff) void loadSites();
        if (!cdKeysOff) void loadCdKeys();
      }
    }, env.refreshIntervalMs);
    return () => clearInterval(t);
  }, [env.refreshIntervalMs, loadOverview, loadSites, sitesOff, loadCdKeys, cdKeysOff]);

  /** A site action's answer is the new list (spec §13.13 API). */
  const siteAction = async (run: () => Promise<AdminSitesResponse>, done: string, what: string) => {
    try {
      const s = await run();
      if (alive.current) setSites(s);
      toast(done, 'success');
    } catch (e) {
      fail(e, what);
    }
  };
  const siteName = (r: AdminSiteRow) => safeSiteUrl(r.url) ?? `${r.login}/${r.slug}`;

  /** *(featured)* One pin request at a time: a click meanwhile does nothing. */
  const pinOnce = async (fn: () => Promise<void>) => {
    if (pinBusy.current) return;
    pinBusy.current = true;
    try {
      await fn();
    } finally {
      pinBusy.current = false;
    }
  };

  /** *(featured)* Pin, approve or move a work (`{at}`, `{approve: true, build}`, `{build}`); the answer is the new list. */
  const pinWork = (t: PinTarget, req: AdminPinRequest, done: string) =>
    pinOnce(() => siteAction(() => api.adminPinSite(t.userId, t.projectId, req), done, `Could not change the pin of ${t.login}/${t.slug}`));

  /**
   * *(featured)* Unpin asks nothing; its toast offers Undo: the former position (at most the end) and the approved build.
   * After Undo the focus goes back to where the Unpin was: the row's toggle, else the card's pin (its Unpin).
   */
  const unpinWork = (t: Unpinned) =>
    pinOnce(async () => {
      const origin = document.activeElement;
      try {
        const s = await api.adminUnpinSite(t.userId, t.projectId);
        if (alive.current) setSites(s);
        setUndo({
          key: ++undoKey.current,
          message: FEATURED_CARD_TEXT.unpinned(t.login, t.slug),
          run: () => {
            const n = sitesNow.current?.featured?.pins.length ?? 0;
            const at = Math.max(1, Math.min(t.position, n + 1));
            const from = document.activeElement; // Undo itself
            void pinWork(t, { at, build: t.approvedCompile }, FEATURED_CARD_TEXT.pinnedAgain(t.login, t.slug)).then(() => {
              if (!alive.current || !(focusLost() || document.activeElement === from)) return;
              if (origin instanceof HTMLElement && origin.isConnected && origin !== document.body) origin.focus();
              else setPinFocus({ pin: pinKey(t), action: 'unpin', from, seq: ++focusSeq.current });
            });
          },
        });
      } catch (e) {
        fail(e, `Could not unpin ${t.login}/${t.slug}`);
      }
    });
  const unpinPin = (p: AdminFeaturedPin) => unpinWork({ userId: p.userId, projectId: p.projectId, login: p.login, slug: p.slug, position: p.position, approvedCompile: p.approvedCompile });
  const unpinRow = (r: AdminSiteRow) => {
    const p = sites?.featured?.pins.find((x) => x.userId === r.userId && x.projectId === r.projectId);
    return unpinWork({ userId: r.userId, projectId: r.projectId, login: r.login, slug: r.slug, position: p?.position ?? r.featured ?? 1, approvedCompile: p?.approvedCompile ?? r.compile });
  };

  const signOut = async () => {
    try {
      await api.logout();
    } catch (e) {
      if (!(e instanceof CloudApiError && e.signedOut)) return fail(e, 'Could not sign out');
    }
    env.navigate('/');
  };

  const now = env.now();
  const cards = overview && {
    host: <HostCard host={overview.host} />,
    acl: <AclCard acl={overview.acl} now={now} />,
    ai: overview.ai ? <AiCard ai={overview.ai} now={now} /> : null,
    users: <UsersCard users={overview.users} now={now} ai={overview.ai !== undefined} onStop={(u) => setPending({ kind: 'stop', user: u })} onEndSessions={(u) => setPending({ kind: 'end', user: u })} />,
    cdKeys: cdKeysOff ? null : cdKeys ? (
      <CdKeysCard data={cdKeys} now={now} />
    ) : cdKeysError ? (
      <Alert
        severity="error"
        action={
          <Button color="inherit" size="small" onClick={() => void loadCdKeys()}>
            Try again
          </Button>
        }
      >
        Could not load the CD-Keys: {cdKeysError}
      </Alert>
    ) : null,
    sites: sites && !sitesOff ? (
      <SitesCard
        data={sites}
        now={now}
        onUnpublish={(r) => {
          setReason('');
          setPending({ kind: 'unpublish', site: r });
        }}
        onBlock={(r) => {
          setReason('');
          setPending({ kind: 'block', site: r });
        }}
        onUnblock={(b) => void siteAction(() => api.adminPublishing(b.userId, false), `Unblocked ${b.login}`, `Could not unblock ${b.login}`)}
        onPin={(r) => void pinWork(r, { build: r.compile }, FEATURED_CARD_TEXT.pinned(r.login, r.slug))}
        onUnpin={(r) => void unpinRow(r)}
      />
    ) : sitesError && !sitesOff ? (
      <Alert
        severity="error"
        action={
          <Button color="inherit" size="small" onClick={() => void loadSites()}>
            Try again
          </Button>
        }
      >
        Could not load the published sites: {sitesError}
      </Alert>
    ) : null,
    featured: sites?.featured && !sitesOff ? <FeaturedCard featured={sites.featured} sites={sites.sites} now={now} publicHost={env.location.host} onPin={pinWork} onUnpin={unpinPin} focusRequest={pinFocus} /> : null,
    audit: <AuditCard entries={audit} hasMore={next !== undefined} loading={auditLoading} onMore={() => void loadAudit(next)} onRefresh={() => void loadAudit()} now={now} />,
    note: (
      <Typography color="text.secondary" sx={{ fontSize: 12 }}>
        Retire, grow, shrink and rebind are done on the host with <code>halugraph-cloud</code> (see the operator runbook).
      </Typography>
    ),
  };
  const screens: NavScreen<AdminScreen>[] = [
    { key: 'host', label: ADMIN_SCREENS.host, icon: <Dns />, note: overview && (!overview.acl.ok || overview.acl.accountsProblem) ? 'needs a look' : undefined },
    { key: 'users', label: ADMIN_SCREENS.users, icon: <People /> },
    ...(sitesOff ? [] : [{ key: 'sites' as const, label: ADMIN_SCREENS.sites, icon: <Public />, note: sites?.featured && sites.featured.waiting > 0 ? 'works wait for approval' : undefined }]),
    { key: 'log', label: ADMIN_SCREENS.log, icon: <History /> },
  ];

  return (
    <Page>
      <Header subtitle={phone && screen !== 'host' ? ADMIN_SCREENS[screen] : 'Admin'} login={phone ? undefined : (selfLogin ?? undefined)} onSignOut={signedOut || phone ? undefined : () => void signOut()}>
        {selfLogin ? (
          <Button size="small" color="inherit" href={`/${selfLogin}/`}>
            Your dashboard
          </Button>
        ) : null}
      </Header>
      <Box component="main" sx={phone ? { ...phoneMain, pb: navSpace(false) } : { maxWidth: 1400, mx: 'auto', px: { xs: 2, md: 3 }, py: 3 }}>
        {signedOut ? (
          <Alert severity="info">You are signed out — taking you to the sign-in…</Alert>
        ) : error && !overview ? (
          error.status === 404 ? (
            <Alert severity="warning">This page does not exist.</Alert>
          ) : (
            <Alert
              severity="error"
              action={
                <Button color="inherit" size="small" onClick={() => void loadOverview()}>
                  Try again
                </Button>
              }
            >
              Could not load the admin overview: {error.message}
            </Alert>
          )
        ) : !cards ? (
          <Stack direction="row" spacing={1.5} sx={{ alignItems: 'center', py: 6, justifyContent: 'center' }}>
            <CircularProgress size={18} />
            <Typography color="text.secondary">Loading…</Typography>
          </Stack>
        ) : (
          <>
            {/* one tree for both forms, as on the dashboard */}
            <Box sx={phone ? phoneCards : { display: 'grid', gridTemplateColumns: { xs: '1fr', lg: 'minmax(0, 3fr) minmax(0, 2fr)' }, gap: 2 }}>
              {(phone ? PHONE_ORDER : DESKTOP_ORDER).map((k) => (cards[k] ? <Slot key={k} on={!phone || SCREEN_OF[k] === screen} wide={!phone && k !== 'host' && k !== 'acl'}>{cards[k]}</Slot> : null))}
            </Box>
            {phone ? <PhoneNav screens={screens} current={screen} onChange={setScreen} /> : null}
          </>
        )}
      </Box>
      <ConfirmDialog
        open={pending?.kind === 'stop'}
        title={`Stop the workspace of ${pending?.kind === 'stop' ? pending.user.login : ''}?`}
        confirmLabel="Stop"
        danger
        onClose={() => setPending(null)}
        onConfirm={async () => {
          if (pending?.kind !== 'stop') return;
          const u = pending.user;
          try {
            await api.adminStopWorkspace(u.id);
            toast(`Stopped the workspace of ${u.login}`, 'success');
          } catch (e) {
            fail(e, `Could not stop the workspace of ${u.login}`);
          }
          void loadOverview();
        }}
      >
        <Typography sx={{ fontSize: 13 }}>Their terminals and agents end; their files stay. They can start it again by opening a project.</Typography>
      </ConfirmDialog>
      <ConfirmDialog
        open={pending?.kind === 'end'}
        title={`End every session of ${pending?.kind === 'end' ? pending.user.login : ''}?`}
        confirmLabel="End sessions"
        danger
        onClose={() => setPending(null)}
        onConfirm={async () => {
          if (pending?.kind !== 'end') return;
          const u = pending.user;
          try {
            await api.adminEndSessions(u.id);
            toast(`Ended the sessions of ${u.login}`, 'success');
          } catch (e) {
            fail(e, `Could not end the sessions of ${u.login}`);
          }
        }}
      >
        <Typography sx={{ fontSize: 13 }}>They are signed out in every browser and can sign in again while they are in the ACL.</Typography>
        {pending?.kind === 'end' && pending.user.assistants !== undefined ? <Typography sx={{ fontSize: 13, mt: 1 }}>{ASSISTANTS_TEXT.adminEnd}</Typography> : null}
      </ConfirmDialog>
      <ConfirmDialog
        open={pending?.kind === 'unpublish'}
        title={`Unpublish ${pending?.kind === 'unpublish' ? siteName(pending.site) : ''}?`}
        confirmLabel="Unpublish"
        danger
        onClose={() => setPending(null)}
        onConfirm={async () => {
          if (pending?.kind !== 'unpublish') return;
          const r = pending.site;
          await siteAction(() => api.adminUnpublishSite(r.userId, r.projectId, reason), `Unpublished ${siteName(r)}`, `Could not unpublish ${siteName(r)}`);
        }}
      >
        <Typography sx={{ fontSize: 13, mb: 1.5 }}>{ADMIN_SITES_TEXT.unpublish}</Typography>
        {pending?.kind === 'unpublish' ? <PinnedSentences data={sites} site={pending.site} all={false} /> : null}
        <TextField
          label={ADMIN_SITES_TEXT.reason}
          value={reason}
          onChange={(e) => setReason(e.target.value)}
          fullWidth
          size="small"
          slotProps={{ htmlInput: { 'aria-label': ADMIN_SITES_TEXT.reason, maxLength: 200 } }}
        />
      </ConfirmDialog>
      <ConfirmDialog
        open={pending?.kind === 'block'}
        title={`Block ${pending?.kind === 'block' ? pending.site.login : ''}?`}
        confirmLabel={DASH_LABELS.blockPublishing}
        danger
        onClose={() => setPending(null)}
        onConfirm={async () => {
          if (pending?.kind !== 'block') return;
          const r = pending.site;
          await siteAction(() => api.adminPublishing(r.userId, true, reason), `Blocked ${r.login} from publishing`, `Could not block ${r.login}`);
        }}
      >
        <Typography sx={{ fontSize: 13, mb: 1.5 }}>{ADMIN_SITES_TEXT.block}</Typography>
        {pending?.kind === 'block' ? <PinnedSentences data={sites} site={pending.site} all /> : null}
        <TextField
          label={ADMIN_SITES_TEXT.reason}
          value={reason}
          onChange={(e) => setReason(e.target.value)}
          fullWidth
          size="small"
          slotProps={{ htmlInput: { 'aria-label': ADMIN_SITES_TEXT.reason, maxLength: 200 } }}
        />
      </ConfirmDialog>
      <UndoSnackbar offer={undo} onClose={() => setUndo(null)} />
    </Page>
  );
}
