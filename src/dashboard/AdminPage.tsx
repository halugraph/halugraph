/**
 * The admin page at `/_/admin/` (spec §13.3): users, usage, running workspaces, host memory and disk, the ACL as
 * loaded, the audit log. Admins can end a user's sessions and stop a workspace — never open anyone's dashboard,
 * project UI, terminals or files (no links into users). Destructive actions are CLI-only on the host.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Alert,
  Box,
  Button,
  Chip,
  CircularProgress,
  LinearProgress,
  Stack,
  Table,
  TableBody,
  TableCell,
  TableContainer,
  TableHead,
  TableRow,
  Tooltip,
  Typography,
} from '@mui/material';
import Refresh from '@mui/icons-material/Refresh';
import type { AdminOverviewResponse, AdminUserRow, AuditEntry } from '../shared/cloudApi';
import { CloudApiError } from './api';
import { ConfirmDialog, Header, Section, UsageBar } from './components';
import { useDashEnv } from './env';
import { formatBytes, formatDateTime, formatRelative, workspaceStatusLabel } from './format';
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

function UsersCard({ users, now, onStop, onEndSessions }: { users: AdminUserRow[]; now: number; onStop: (u: AdminUserRow) => void; onEndSessions: (u: AdminUserRow) => void }) {
  return (
    <Section title="Users" subtitle={`${users.length}`} testId="users">
      <TableContainer sx={{ mx: -2, width: 'auto', overflowX: 'auto' }}>
        <Table size="small" aria-label="Users" sx={{ minWidth: 820 }}>
          <TableHead>
            <TableRow>
              <TableCell sx={head}>User</TableCell>
              <TableCell sx={head}>Workspace</TableCell>
              <TableCell sx={{ ...head, minWidth: 180 }}>Storage</TableCell>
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
                  </TableCell>
                  <TableCell sx={cell}>
                    <Typography sx={{ fontSize: 12.5 }}>{workspaceStatusLabel(u.workspace)}</Typography>
                    {u.workspace.version ? (
                      <Typography color="text.secondary" sx={{ fontSize: 11.5 }}>
                        {u.workspace.version}
                        {u.workspace.outdated ? ' (outdated)' : ''}
                      </Typography>
                    ) : null}
                  </TableCell>
                  <TableCell sx={cell}>{u.usage ? <UsageBar usage={u.usage} label={`Storage of ${u.login}`} dense /> : <Typography color="text.secondary" sx={{ fontSize: 12 }}>—</Typography>}</TableCell>
                  <TableCell sx={cell} align="right">
                    {u.projects}
                  </TableCell>
                  <TableCell sx={cell}>{u.lastLoginAt ? <Tooltip title={formatDateTime(u.lastLoginAt)}><span>{formatRelative(u.lastLoginAt, now)}</span></Tooltip> : '—'}</TableCell>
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
                <TableCell sx={{ ...cell, whiteSpace: 'nowrap' }}>
                  <Tooltip title={formatRelative(e.ts, now)}>
                    <span>{formatDateTime(e.ts)}</span>
                  </Tooltip>
                </TableCell>
                <TableCell sx={{ ...cell, fontFamily: 'monospace' }}>{e.event}</TableCell>
                <TableCell sx={cell}>{e.actor ? e.actor.login : '—'}</TableCell>
                <TableCell sx={cell}>{e.target ?? ''}</TableCell>
                <TableCell sx={cell}>
                  <Chip label={e.result} color={RESULT_COLOR[e.result] ?? 'default'} variant="outlined" sx={{ height: 18, fontSize: 11 }} />
                  {e.reason ? (
                    <Typography component="span" color="text.secondary" sx={{ fontSize: 11.5, ml: 0.75 }}>
                      {e.reason}
                    </Typography>
                  ) : null}
                </TableCell>
                <TableCell sx={{ ...cell, fontFamily: 'monospace', fontSize: 11.5 }}>{e.ip ?? ''}</TableCell>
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

type Pending = { kind: 'stop' | 'end'; user: AdminUserRow } | null;

export function AdminPage() {
  const env = useDashEnv();
  const { api } = env;
  const { toast, toastError } = useToast();
  const [overview, setOverview] = useState<AdminOverviewResponse | null>(null);
  const [error, setError] = useState<{ status: number; message: string; hint?: string } | null>(null);
  const [selfLogin, setSelfLogin] = useState<string | null>(null);
  const [audit, setAudit] = useState<AuditEntry[]>([]);
  const [next, setNext] = useState<string | undefined>(undefined);
  const [auditLoading, setAuditLoading] = useState(false);
  const [pending, setPending] = useState<Pending>(null);
  const [signedOut, setSignedOut] = useState(false);
  const alive = useRef(true);

  useEffect(() => {
    alive.current = true;
    document.title = 'Admin — halugraph';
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
    void loadAudit();
    api.me().then(
      (m) => alive.current && setSelfLogin(m.user.login),
      () => {},
    );
  }, [api, loadOverview, loadAudit]);

  useEffect(() => {
    if (env.refreshIntervalMs <= 0) return;
    const t = setInterval(() => {
      if (document.visibilityState !== 'hidden') void loadOverview();
    }, env.refreshIntervalMs);
    return () => clearInterval(t);
  }, [env.refreshIntervalMs, loadOverview]);

  const signOut = async () => {
    try {
      await api.logout();
    } catch (e) {
      if (!(e instanceof CloudApiError && e.signedOut)) return fail(e, 'Could not sign out');
    }
    env.navigate('/');
  };

  const now = env.now();
  return (
    <Box sx={{ minHeight: '100vh', bgcolor: (t) => t.palette.hlg.editor }}>
      <Header subtitle="Admin" login={selfLogin ?? undefined} onSignOut={signedOut ? undefined : () => void signOut()}>
        {selfLogin ? (
          <Button size="small" color="inherit" href={`/${selfLogin}/`}>
            Your dashboard
          </Button>
        ) : null}
      </Header>
      <Box component="main" sx={{ maxWidth: 1400, mx: 'auto', px: { xs: 2, md: 3 }, py: 3 }}>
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
        ) : !overview ? (
          <Stack direction="row" spacing={1.5} sx={{ alignItems: 'center', py: 6, justifyContent: 'center' }}>
            <CircularProgress size={18} />
            <Typography color="text.secondary">Loading…</Typography>
          </Stack>
        ) : (
          <Stack spacing={2}>
            <Box sx={{ display: 'grid', gridTemplateColumns: { xs: '1fr', lg: 'minmax(0, 3fr) minmax(0, 2fr)' }, gap: 2 }}>
              <HostCard host={overview.host} />
              <AclCard acl={overview.acl} now={now} />
            </Box>
            <UsersCard users={overview.users} now={now} onStop={(u) => setPending({ kind: 'stop', user: u })} onEndSessions={(u) => setPending({ kind: 'end', user: u })} />
            <AuditCard entries={audit} hasMore={next !== undefined} loading={auditLoading} onMore={() => void loadAudit(next)} onRefresh={() => void loadAudit()} now={now} />
            <Typography color="text.secondary" sx={{ fontSize: 12 }}>
              Retire, grow, shrink and rebind are done on the host with <code>halugraph-cloud</code> (see the operator runbook).
            </Typography>
          </Stack>
        )}
      </Box>
      <ConfirmDialog
        open={pending?.kind === 'stop'}
        title={`Stop the workspace of ${pending?.user.login ?? ''}?`}
        confirmLabel="Stop"
        danger
        onClose={() => setPending(null)}
        onConfirm={async () => {
          const u = pending!.user;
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
        title={`End every session of ${pending?.user.login ?? ''}?`}
        confirmLabel="End sessions"
        danger
        onClose={() => setPending(null)}
        onConfirm={async () => {
          const u = pending!.user;
          try {
            await api.adminEndSessions(u.id);
            toast(`Ended the sessions of ${u.login}`, 'success');
          } catch (e) {
            fail(e, `Could not end the sessions of ${u.login}`);
          }
        }}
      >
        <Typography sx={{ fontSize: 13 }}>They are signed out in every browser and can sign in again while they are in the ACL.</Typography>
      </ConfirmDialog>
    </Box>
  );
}
