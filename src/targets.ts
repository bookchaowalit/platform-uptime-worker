// Everything the monitor checks. `group` decides visibility: only `own` targets appear on the
// public /status page; `client` targets are checked and alerted on but shown only with the token.
// Happy Teeth is deliberately absent (owner decision: that org's systems are not ours to touch).
// Keep each URL pointed at a cheap health endpoint, never at a page that does real work.

export interface Target {
  name: string;
  url: string;
  group: 'own' | 'client';
  /** Railway "sleep when idle" service: probed hourly so the monitor does not keep it awake. */
  sleeps?: boolean;
  /** Read a field of the JSON body too: an HTTP 200 alone does not prove a dependency works. */
  json?: JsonCheck;
}

/**
 * The target is down while the body's `field` holds a value in `down`, even on HTTP 200. A value in
 * `retry` (a probe the service has only just started) is read once more after `retryAfterMs`; if it
 * is still there the check counts as up, so a cold start alone never alerts. A body without the
 * field, or one that is not JSON, is down: the endpoint changed and the check would no longer mean
 * anything. Each retry is one more subrequest in the target's shard.
 */
export interface JsonCheck {
  field: string;
  down: string[];
  retry?: string[];
  retryAfterMs?: number;
}

export interface HeartbeatSpec {
  job: string;
  maxAgeHours: number;
  // Failed runs in a row before the first alert (default 1). For frequent jobs whose single failure
  // is usually a passing blip; the recovery note is then sent only after an alert went out.
  failuresBeforeAlert?: number;
  // ISO time the job was first watched. Until it reports once, it counts as overdue only after
  // since + maxAgeHours, so adding a job does not alert before its first scheduled run.
  since?: string;
  // Hours a good record may age before an ok heartbeat is written again (default min(maxAge/2, 1)).
  // Staleness adds it back, so an alert comes after maxAgeHours + refreshHours. For frequent jobs on
  // the KV write budget (free plan 1,000/day): an hourly job with 2 writes 12 times a day, not 24.
  refreshHours?: number;
}

const railway = (host: string, path = '/health') => `https://${host}.up.railway.app${path}`;

// Services with Railway sleepApplication (serverless) in their .railway/railway.ts. Railway puts a
// service to sleep after about 10 minutes without traffic; a probe every 5 minutes would keep all
// of them awake (and billed) around the clock. They are probed once an hour instead: a check wakes
// the service, which then sleeps again.
// Railway services that sleep but are reached on a custom domain instead of *.up.railway.app.
export const RAILWAY_CUSTOM_DOMAINS = ['gateway.bookchaowalit.com', 'minutes.bookchaowalit.com'];

const SLEEPS = new Set([
  'finance-accounts-api', 'transactions-api', 'budgets-api', 'cash-flow-api', 'reconciliations-api',
  'business-assets-api', 'investments-api', 'liabilities-api', 'subscriptions-api', 'tax-api',
  'goals-api', 'habits-api', 'decisions-api', 'diary-api', 'health-api', 'time-api',
  'roles-skills-api', 'operating-api', 'opportunities-api', 'learning-api', 'projects-api',
  'content-api', 'radar-api', 'accounts-api', 'accounts-metadata-api', 'automation-api',
  'intake-api', 'notifications-api', 'integrations-api', 'knowledge-api', 'saas-catalog-api',
  'communication-api',
  'security-api', 'payment-api', 'credits-api', 'meeting-minutes-api',
  'tracking-api',
]);

const ALL_TARGETS: Target[] = [
  // Platform
  { name: 'tasks-api', url: railway('tasks-api-production-4785'), group: 'own' },
  // By the address programs use; it can point at the home standby (platform-infra-kit home-standby).
  { name: 'identity-api', url: 'https://identity.bookchaowalit.com/health', group: 'own' },
  { name: 'ai-gateway', url: 'https://api.bookchaowalit.com/healthz', group: 'own' },
  { name: 'checkin-worker', url: 'https://solo-empire-checkin.bookchaowalit.workers.dev/health', group: 'own' },
  // Signed inbound webhooks (platform-webhooks-worker, Stripe receiver; live 2026-10-23).
  { name: 'hooks-worker', url: 'https://hooks.bookchaowalit.com/healthz', group: 'own' },
  // Job queue Worker (platform-jobs-worker, ADR-0008); /healthz answers 503 while jobs-dlq holds parked jobs.
  { name: 'jobs-worker', url: 'https://solo-empire-jobs.bookchaowalit.workers.dev/healthz', group: 'own' },
  // Remote MCP tool hub (platform-mcp-remote-worker).
  { name: 'mcp-remote', url: 'https://solo-empire-mcp-remote.bookchaowalit.workers.dev/healthz', group: 'own' },
  { name: 'accounts-api', url: railway('accounts-api-production-cfee'), group: 'own' },
  { name: 'accounts-metadata-api', url: railway('accounts-metadata-api-production'), group: 'own' },
  { name: 'automation-api', url: railway('automation-api-production-af8e'), group: 'own' },
  { name: 'intake-api', url: railway('intake-api-production'), group: 'own' },
  { name: 'notifications-api', url: railway('notifications-api-production-c9d8'), group: 'own' },
  { name: 'integrations-api', url: railway('solo-integrations-production'), group: 'own' },
  { name: 'saas-catalog-api', url: railway('solo-saas-catalog-production'), group: 'own' },
  // /ready, not /health: /health answers 200 without the database. From 2026-12-09 the Neon free-plan
  // transfer quota of platform-knowledge was used up and every read failed with 500 for a day while
  // /health stayed green. /ready reports `store` (available | unavailable | checking) from a
  // background ping; it is still 200 when the store is down, so the field decides.
  {
    name: 'knowledge-api',
    url: railway('solo-knowledge-api-production', '/ready'),
    group: 'own',
    json: { field: 'store', down: ['unavailable', 'disabled'], retry: ['checking'], retryAfterMs: 8_000 },
  },
  // empire-mcp is left out until it is deployed: the Railway service exists but has never
  // run (platform-empire docs/runbooks/remote-mcp.md), so its domain answers "Application not found".
  { name: 'ai-usage-display', url: 'https://board.bookchaowalit.com/health', group: 'own' },
  // Finance
  { name: 'finance-accounts-api', url: railway('finance-accounts-api-production'), group: 'own' },
  { name: 'transactions-api', url: railway('transactions-api-production-4078'), group: 'own' },
  { name: 'budgets-api', url: railway('budgets-api-production-690e'), group: 'own' },
  { name: 'cash-flow-api', url: railway('cash-flow-api-production'), group: 'own' },
  { name: 'reconciliations-api', url: railway('reconciliations-api-production'), group: 'own' },
  { name: 'business-assets-api', url: railway('business-assets-api-production'), group: 'own' },
  { name: 'investments-api', url: railway('investments-api-production'), group: 'own' },
  { name: 'liabilities-api', url: railway('liabilities-api-production'), group: 'own' },
  { name: 'subscriptions-api', url: railway('subscriptions-api-production-b1d4'), group: 'own' },
  { name: 'tax-api', url: railway('tax-api-production-57f6'), group: 'own' },
  // Finance suite entry point (finance-api, SPEC-001): stateless views over the finance cells.
  // Labelled finance-suite-api so it hashes into shard 1 (shard 0 is at its 50-subrequest budget).
  { name: 'finance-suite-api', url: railway('finance-api-production-12ec36af'), group: 'own' },
  // Sales
  { name: 'offers-api', url: railway('offers-api-production'), group: 'own' },
  // Book Platform services (bookchaowalit-backend/platform-*), deployed 2026-10-29
  { name: 'communication-api', url: railway('communication-api-production', '/readyz'), group: 'own' },
  // media, data, workflow, commerce, logistics and developer were archived 2026-11-18 (SCALE-READINESS
  // D2: no caller, Railway compute budget) and are not probed. Their Railway deployments, still answering
  // /readyz 200 at the 2026-11-29 coverage audit, were removed that day on the owner's word (services,
  // variables and Neon databases kept). Re-add the target with its /readyz URL and the SLEEPS entry when
  // one is redeployed.
  { name: 'security-api', url: railway('security-api-production-f817', '/readyz'), group: 'own' }, // 2026-11-02
  { name: 'payment-api', url: railway('payment-api-production-3a91', '/readyz'), group: 'own' }, // 2026-11-05, Stripe test mode
  { name: 'credits-api', url: railway('credits-api-production-6d80', '/readyz'), group: 'own' }, // 2026-11-08, platform-credits SPEC-003
  // Edge gateway (platform-api-gateway SPEC-001) behind the Cloudflare proxy; /healthz skips the edge lock.
  // Probed every 5 minutes, not hourly (2026-11-11): crons, Workers and owner tools call the cells
  // through it and cells are moving to gateway-only (SPEC-002 enforce), so an outage must alert in
  // ~10 minutes. The probe keeps the serverless service awake.
  { name: 'api-gateway', url: 'https://gateway.bookchaowalit.com/healthz', group: 'own' }, // 2026-11-03
  // Life
  { name: 'goals-api', url: railway('goals-api-production-c16e'), group: 'own' },
  { name: 'habits-api', url: railway('habits-api-production-e516'), group: 'own' },
  { name: 'decisions-api', url: railway('decisions-api-production-1ef5'), group: 'own' },
  { name: 'diary-api', url: railway('diary-api-production-2db8'), group: 'own' },
  { name: 'health-api', url: railway('health-api-production-c72f'), group: 'own' },
  { name: 'time-api', url: railway('time-api-production-2050'), group: 'own' },
  { name: 'roles-skills-api', url: railway('roles-skills-api-production'), group: 'own' },
  { name: 'operating-api', url: railway('operating-api-production'), group: 'own' },
  { name: 'opportunities-api', url: railway('opportunities-api-production'), group: 'own' },
  { name: 'learning-api', url: railway('learning-api-production-3cee'), group: 'own' },
  { name: 'projects-api', url: railway('projects-api-production-f4eb'), group: 'own' },
  { name: 'content-api', url: railway('content-api-production-bca7'), group: 'own' },
  { name: 'radar-api', url: railway('radar-api-production-7fe7'), group: 'own' },
  // Productivity tracking cell (productivity-tracking-api, SPEC-003), found unprobed by the 2026-11-29 audit.
  { name: 'tracking-api', url: railway('tracking-api-production-66f099ee', '/readyz'), group: 'own' },
  // Ventures and tools
  { name: 'crm-api (income-pipeline)', url: railway('crm-api-production-19fd'), group: 'own' },
  { name: 'crm-api (agency-crm)', url: railway('crm-api-production-a7e0'), group: 'own' },
  { name: 'thai-business-api', url: 'https://thaiapi.bookchaowalit.com/health', group: 'own' }, // 2026-12-17, online since 2026-12-17
  { name: 'owner-web', url: 'https://solo-web-one.vercel.app/api/health', group: 'own' }, // 2026-12-17, solo-web
  // สวนกลาง (juristic-office app), production: the API's health check and a page of the web that reads no data.
  { name: 'suanklang-api', url: railway('web-production-24c5e1cc', '/healthz'), group: 'own' },
  { name: 'suanklang-web', url: 'https://suanklang-app.bookchaowalit.com/privacy', group: 'own' },
  // Its sales page and the residents' web are separate Vercel projects.
  { name: 'suanklang-site', url: 'https://suanklang.bookchaowalit.com', group: 'own' },
  { name: 'suanklang-resident', url: 'https://suanklang-web.bookchaowalit.com/login', group: 'own' },
  // แยกชิ้น (ERP modules for sale): the free trial.
  { name: 'yaekchin', url: 'https://yaekchin.bookchaowalit.com', group: 'own' },
  // โพสต์ถึงขาย (marketing-social-studio-web): /healthz answers 503 when its database is down.
  { name: 'social-studio', url: 'https://posttosale.bookchaowalit.com/healthz', group: 'own' },
  // Its post sender: 503 when the sender stopped for a minute or a due post waits over 10 minutes.
  { name: 'social-studio-sender', url: 'https://posttosale.bookchaowalit.com/healthz/worker', group: 'own' },
  // CoAgent LINE bot (realestate-property-scraper, property/coagent): liveness only.
  { name: 'coagent-line', url: railway('coagent-line-production', '/health'), group: 'own' },
  { name: 'book-job-data-api', url: railway('book-job-data-api-production', '/healthz'), group: 'own' },
  { name: 'awesome-web', url: railway('awesome-web-production'), group: 'own' },
  // awesome-api has no public domain and the web's own /health answers without it; the web's Caddy
  // routes /health/api to the API's /health over the private network (devtools-awesome-atlas 4f7b4ee,
  // 2026-11-29 audit).
  { name: 'awesome-api', url: railway('awesome-web-production', '/health/api'), group: 'own' },
  // Meeting Minutes (bookchaowalit-ai/meeting-minutes): Railway serverless, so probed hourly.
  { name: 'meeting-minutes-api', url: 'https://minutes.bookchaowalit.com/healthz', group: 'own' },
  // Meta share-to-Telegram capture webhook (data-lake-pipelines workers/meta-capture).
  { name: 'meta-capture', url: 'https://meta-capture.bookchaowalit.workers.dev/health', group: 'own' },
  // AI gateway media worker (platform-ai-gateway-api workers/media-worker, SPEC-003).
  { name: 'ai-media-worker', url: 'https://solo-ai-media-worker.bookchaowalit.workers.dev/healthz', group: 'own' },
  // Sales notebook for a market stall (commerce-stall-sales-web): Worker and R2.
  { name: 'stall-sales', url: 'https://stall-sales.bookchaowalit.workers.dev/healthz', group: 'own' },
  { name: 'bookchaowalit.com', url: 'https://bookchaowalit.com', group: 'own' },
  { name: 'tracking.bookchaowalit.com', url: 'https://tracking.bookchaowalit.com', group: 'own' },
  // Clients (hosted by us). The Oak API services (ev3, a2n, tma, scannpop) and their db-backup crons
  // have been paused on Railway since the 2026-11-07 usage-limit stop and Oak work is hands off, so
  // they are not probed; add them back here if those projects are resumed.
  { name: 'ev3-web', url: 'https://ev3-web.vercel.app', group: 'client' },
  { name: 'a2n-web', url: 'https://a2n-web.vercel.app', group: 'client' },
  { name: 'tma-moldflow-web', url: 'https://tma-moldflow-web.vercel.app', group: 'client' },
  { name: 'scanpop.co', url: 'https://scanpop.co', group: 'client' },
  { name: 'raidenai-api (teeparinwat)', url: railway('raidenai-api-production'), group: 'client' },
  {
    name: 'teeparinwat-web',
    url: 'https://book-freelance-teeparinwat-frontend.vercel.app',
    group: 'client',
  },
];

export const TARGETS: Target[] = ALL_TARGETS.map((t) => (SLEEPS.has(t.name) ? { ...t, sleeps: true } : t));
export const SLEEPING_TARGET_NAMES = SLEEPS;

// Jobs that must report in. A job that misses its window raises an alert.
// `db-backup` covers the Neon databases (Railway project ops-backups); each Railway-hosted
// database is backed up by a cron service inside its own project (private network only).
export const HEARTBEATS: HeartbeatSpec[] = [
  'db-backup',
  'db-backup-teeparinwat',
  'db-backup-social-studio',
].map((job) => ({ job, maxAgeHours: 26 } as HeartbeatSpec)).concat([
  // Weekly automation-token rotation (platform-empire token-rotate cron, Sundays). 8 days =
  // one missed run plus a day; tokens live 30 days and rotate 10 days early, so an alert comes
  // well before any token expires.
  { job: 'token-rotate', maxAgeHours: 8 * 24 },
  // Monthly restore drill (platform-db-backup scripts/restore-drill.sh). The alert after 35 days
  // doubles as the reminder that the next drill is due.
  { job: 'restore-drill', maxAgeHours: 35 * 24 },
  // Monthly restore drill of the Proxmox guest backups (platform-infra-kit
  // operations/platform/guest-restore-drill/, first Wednesday 10:00 Asia/Bangkok, one per node).
  // First Wednesdays can be 35 days apart, so 36 days; ok:false (a guest failed) alerts at once.
  { job: 'restore-drill-beelink', maxAgeHours: 36 * 24 },
  { job: 'restore-drill-asus-pve', maxAgeHours: 36 * 24 },
  // Weekly expiry check on beelink (platform-infra-kit operations/platform/expiry-check/,
  // Monday 09:00 Asia/Bangkok): domains, TLS certificates, Tailscale keys and listed tokens.
  // ok:false (something expires soon or a lookup failed) alerts at once; 8 days allows one late run.
  { job: 'expiry-check', maxAgeHours: 8 * 24 },
  // Daily cloud cost check on WSL (platform-cloud-api adapters/cloud_cost_check.py, 08:30
  // Asia/Bangkok, Persistent): Railway projection vs budget, Cloudflare/Vercel/Neon still free.
  // ok:false alerts at once; 3 days covers a weekend with Windows asleep.
  { job: 'cloud-costs', maxAgeHours: 3 * 24 },
  // Nightly restic backup of the WSL home to beelink (platform-infra-kit operations/platform/wsl-backup/,
  // 02:30 local, Persistent): the only backup of the repository clones. ok:false (backup, forget, prune
  // or check failed) alerts at once; 50 h = two missed nights. A Windows that is off alerts sooner
  // through workstation-cron.
  { job: 'wsl-backup', maxAgeHours: 50, since: '2026-12-07T15:00:00Z' },
  // Jobs that report each systemd run through `job-heartbeat` (platform-infra-kit operations/platform/
  // job-heartbeat/, ExecStopPost=): ok:false is a failed run (run:<result>-<status>) and alerts at once.
  // beelink: host configuration backup (22:30 UTC) and the off-site backup freshness check (05:00 UTC; fails when
  // the last good off-site copy is over 30 h old). 26 h = one daily run plus two hours.
  { job: 'host-config-backup', maxAgeHours: 26, since: '2026-12-07T22:30:00Z' },
  { job: 'offsite-backup', maxAgeHours: 26, since: '2026-12-08T05:00:00Z' },
  // WSL user timers (Persistent): knowledge store snapshots + owner-cli token (hub bootstrap_machine.py, through
  // a drop-in) and the production storage check. 50 h = two missed days, as wsl-backup.
  { job: 'solo-empire-snapshot', maxAgeHours: 50, since: '2026-12-07T23:00:00Z' },
  { job: 'prod-storage', maxAgeHours: 50, since: '2026-12-08T03:00:00Z' },
  // beelink: daily copy of the Minecraft world backups out of VM 130 (platform-infra-kit
  // operations/platform/mc-backup-pull, 22:00 UTC); fails when the VM's newest backup is 12 h old or more.
  { job: 'mc-world-backup', maxAgeHours: 26, since: '2026-12-08T22:00:00Z' },
  // beelink: warm standby PostgreSQL for the Neon databases (CT 150, platform-infra-kit operations/platform/
  // neon-standby, 21:00 UTC): restores each new dump from db-backups-mirror and checks its row counts. Fails when a
  // target does not restore or match, or when the standby is promoted (apps use it) and so is not refreshed.
  { job: 'neon-standby', maxAgeHours: 26, since: '2026-12-11T21:30:00Z' },
  // WSL: nightly encrypted export of Infisical secrets, Railway and Cloudflare settings (platform-infra-kit
  // operations/platform/platform-config-backup/, user timer 02:10 local). Fails on a failed part or a count that
  // drops below 80 % of the night before. 50 h = two missed nights, as wsl-backup.
  { job: 'platform-config-backup', maxAgeHours: 50, since: '2026-12-10T20:00:00Z' },
  // WSL: auto-repair of failed scheduled jobs (hub infra/scripts/agent/job_autorepair.py, user timer every 30 min,
  // through job-heartbeat). ok:false is a failed run of the repair job itself (what it could not repair reaches the
  // owner as its own alert). refreshHours 2 keeps KV writes low; 50 h = two missed days, as the other WSL timers.
  { job: 'job-autorepair', maxAgeHours: 50, refreshHours: 2, since: '2026-12-13T12:00:00Z' },
  // Agency notifications (sales-crm services/crm-api agency_worker.py, Railway project agency-crm cron
  // `agency-notify`, every 30 min): ok:false names the failed delivery (deliver:<code>) or setup error. Two failed
  // runs in a row before the first alert; an ok run refreshes every 2 h (KV budget), so a stopped cron alerts
  // 2-4 h after its last run.
  { job: 'agency-notify', maxAgeHours: 2, refreshHours: 2, failuresBeforeAlert: 2, since: '2026-12-08T00:00:00Z' },
  // Job discovery capture + R2 ingest (career-job-scraper scheduled-capture workflow, every 6 h).
  // 13 h = one missed or delayed GitHub schedule run plus an hour before the alert.
  { job: 'job-capture', maxAgeHours: 13 },
  // News capture + R2 replay (content-news-scraper Railway cron `news-capture`, every 2 h, D6).
  // 5 h = two missed runs plus an hour.
  { job: 'news-capture', maxAgeHours: 5 },
  // Evening check-in (life-checkin-worker SPEC-002): after the 21:30 prompt the Worker checks its
  // webhook and reports. 25 h = one daily run plus an hour; ok:false alerts at once.
  { job: 'checkin-daily', maxAgeHours: 25 },
  // Stripe reconcile (platform-empire Railway cron `stripe-reconcile`, daily 02:30 UTC): live Stripe payments
  // against the ledger. 26 h = one daily run plus two hours; ok:false (errors in the report) alerts at once.
  // It already posted heartbeats; the Worker answered 404 Unknown job until the 2026-11-29 audit.
  { job: 'stripe-reconcile', maxAgeHours: 26, since: '2026-11-29T06:20:00Z' },
  // Notifications dispatcher (platform-notifications-api Railway cron `notifications-dispatcher`, every 30 min):
  // task reminders and the 08:00 morning digest. 2 h = three missed runs plus half an hour; two failed runs
  // in a row before the first alert, since one failed Telegram send is usually a blip.
  { job: 'notifications-dispatcher', maxAgeHours: 2, failuresBeforeAlert: 2, since: '2026-11-29T06:20:00Z' },
  // Outbox → platform graph publishers (platform-cellkit `<cell>-publish` >= 1.3.1, SPEC-004; decisions and
  // habits carry the same code, tasks is platform-empire `empire-publish`; Railway crons hourly at :05 / :10
  // for time). An ok run refreshes every 2 h (KV budget), so a stopped publisher alerts
  // after about 6 h; ok:false (config, publish or crash) alerts after two failed runs in a row.
  ...['goals', 'operating', 'projects', 'roles-skills', 'time', 'decisions', 'habits', 'tasks'].map((cell) => ({
    job: `${cell}-publisher`,
    maxAgeHours: 4,
    refreshHours: 2,
    failuresBeforeAlert: 2,
    since: '2026-11-29T08:30:00Z',
  })),
  // Recurring tasks (platform-empire Railway cron `recurring-gen`, daily 17:15 UTC = 00:15 Bangkok);
  // 26 h = one daily run plus two hours. Weekly crons: habits autogrant (life-habits-api, Saturday 17:15 UTC)
  // and the Hiring Demand Radar (bookchaowalit-agency/venture-job-agency `hiring-radar`, Monday 01:00 UTC),
  // 8 days = one missed week plus a day. All three since the 2026-11-29 coverage audit.
  { job: 'recurring-gen', maxAgeHours: 26, since: '2026-11-29T10:00:00Z' },
  { job: 'habits-autogrant', maxAgeHours: 8 * 24, since: '2026-11-29T10:00:00Z' },
  { job: 'hiring-radar', maxAgeHours: 8 * 24, since: '2026-11-29T10:00:00Z' },
  // GitHub workflows started by the jobs queue (platform-jobs-worker) that had no heartbeat: the queue alerts
  // only when a dispatch fails, and a failed App-dispatched run emails nobody (2026-11-29 audit). Each
  // workflow's last job `heartbeat` reports ok:false when any job failed or was cancelled.
  // stripe-relay (platform-webhooks-worker, hourly :50): Stripe R2 → Kafka; ok refreshes every 2 h (KV).
  // An ok record can be ~3 h old while healthy; it goes late at maxAge + refresh = 4 h, so a stopped
  // relay alerts 2–4 h after its last run.
  { job: 'stripe-relay', maxAgeHours: 2, refreshHours: 2, failuresBeforeAlert: 2, since: '2026-11-29T14:00:00Z' },
  // org-hub-sync (platform-ops-cli, daily 02:00): one run plus two hours.
  { job: 'org-hub-sync', maxAgeHours: 26, since: '2026-11-29T14:00:00Z' },
  // Weekly Monday jobs: one missed week plus a day.
  ...['data-lake-cloud-contract', 'free-cloud-e2e', 'polyglot-bench', 'mcp-catalog-refresh'].map((job) => ({
    job,
    maxAgeHours: 8 * 24,
    since: '2026-11-29T14:00:00Z',
  })),
  // Backlog sync (platform-empire Railway cron `backlog-sync`, hourly at :05, ADR-0006).
  // 3 h = two missed runs plus an hour.
  { job: 'backlog-sync', maxAgeHours: 3, failuresBeforeAlert: 2 },
  // Daily Thai digest of the Chief Findings sheet (data-lake-pipelines Railway cron
  // `sheet-summaries`, 12:00 UTC). 26 h = one daily run plus two hours; ok:false alerts at once.
  { job: 'sheet-summaries', maxAgeHours: 26 },
  // Registry and metadata-catalog export into the R2 lake (data-lake-pipelines Railway cron
  // `registry-export`, 23:40 UTC). 26 h = one daily run plus two hours; ok:false alerts at once.
  { job: 'registry-export', maxAgeHours: 26 },
  // X lakehouse parallel run (data-lake-pipelines Railway cron `x-lakehouse`, 01:20 / 09:20 / 15:20 UTC):
  // Sheet → R2 raw + Supabase curated, then validate. 11 h = the longest gap (10 h) plus an hour;
  // ok:false (validate failed, write refused, or crash) alerts at once.
  { job: 'x-lakehouse', maxAgeHours: 11 },
  // Jobs Silver → dbt marts → Gold on the R2 lake (data-lake-pipelines `jobs-marts` workflow,
  // every 2 h at :47). 5 h = two missed runs plus an hour; ok:false (failed or stale) alerts at once.
  { job: 'jobs-marts', maxAgeHours: 5 },
  // Payment outbox → Kafka commerce.events.v1 (platform-payment Railway cron `payment-relay`, hourly at :50,
  // ADR-0008 M3). 3 h = two missed runs plus an hour; ok:false (relay crashed or a publish failed) alerts at once.
  { job: 'payment-relay', maxAgeHours: 3 },
  // Sales Bronze → dbt marts → Gold → revenue page (data-lake-pipelines `sales-marts` workflow, jobs queue hourly at :20).
  // 3 h = two missed runs plus an hour; ok:false (failed, rejected commerce events, or the page deploy failed) alerts at once.
  { job: 'sales-marts', maxAgeHours: 3 },
  // News Silver → dbt marts → Gold → BI (data-lake-pipelines `news-marts` workflow, jobs queue every 2 h at :35).
  // 5 h = two missed runs plus an hour; ok:false (failed, a feed silent for 6 h, or the BI deploy failed) alerts at once.
  { job: 'news-marts', maxAgeHours: 5 },
  // Owner's public GitHub repos + events → Bronze (data-lake-pipelines `github-activity` workflow, jobs queue daily at 03:10 UTC).
  // 26 h = one daily run plus two hours; ok:false (API, storage or contract error) alerts at once.
  { job: 'github-activity', maxAgeHours: 26 },
  // Hugging Face trending models/datasets/spaces → Bronze (data-lake-pipelines `hf-trending` workflow, jobs queue daily at 03:40 UTC).
  // 26 h = one daily run plus two hours; ok:false (API, storage or contract error) alerts at once.
  { job: 'hf-trending', maxAgeHours: 26 },
  // Top Wikipedia articles th + en → Bronze (data-lake-pipelines `wiki-pageviews` workflow, jobs queue daily at 03:50 UTC).
  // 26 h = one daily run plus two hours; ok:false (API, storage or contract error) alerts at once.
  { job: 'wiki-pageviews', maxAgeHours: 26 },
  // Open feeds: every free feed / keyless API in open-feeds.yaml → Bronze (data-lake-pipelines `open-feeds`
  // workflow, jobs queue hourly at :25). 3 h = two missed runs plus an hour; ok:false (registry or lake
  // error, or more than half of the due feeds failing) alerts at once.
  { job: 'open-feeds', maxAgeHours: 3 },
  // Remote job leads (sales-crm `job-radar` Railway cron, hourly at :07): feeds → lake → job_leads
  // → Telegram. 3 h = two missed runs plus an hour; ok:false (feeds or assist failed) alerts at once.
  // Added after it ran nothing from 2026-10-29 to 11-03 without anyone noticing.
  { job: 'job-radar', maxAgeHours: 3 },
  // Event plane → Bronze (data-lake-pipelines `event-sink` workflow, jobs queue hourly at :05, ADR-0008):
  // 3 h = two missed runs plus an hour; ok:false (event not published, a topic failed, the event did
  // not come back through the lake, or convert failed) alerts at once.
  { job: 'event-sink', maxAgeHours: 3 },
  // Knowledge store outbox → Kafka (platform-knowledge-api `relay-outbox` workflow, jobs queue hourly at :55,
  // ADR-0008 M5): 3 h = two missed runs plus an hour; ok:false (relay failed or rows stuck > 3 h) alerts at once.
  { job: 'knowledge-relay', maxAgeHours: 3 },
  // Intake event outbox → Kafka (platform-intake-api `relay-outbox` workflow, jobs queue hourly at :53, ADR-0008 M5):
  // 3 h = two missed runs plus an hour; ok:false (relay failed or rows stuck > 3 h) alerts at once.
  { job: 'intake-relay', maxAgeHours: 3 },
  // Finance outboxes → Kafka finance.events.v1 (finance-<cell>-api `relay-outbox` workflows, jobs queue hourly at
  // :36–:45, SPEC-005): 3 h = two missed runs plus an hour; ok:false (relay failed or rows stuck > 3 h) alerts at once.
  ...['accounts', 'transactions', 'budgets', 'cash-flow', 'reconciliations', 'business-assets', 'investments', 'liabilities', 'subscriptions', 'tax']
    .map((cell) => ({ job: `finance-relay-${cell}`, maxAgeHours: 3 })),
  // Event notifier, Kafka → Telegram (platform-event-notifier `notify` workflow, jobs queue hourly at :58,
  // ADR-0008 consumer #1): 3 h = two missed runs plus an hour; ok:false (join, consume or send failed) alerts at once.
  { job: 'event-notifier', maxAgeHours: 3 },
  // Credits settlement worker (platform-credits `tick`, Railway cron every 15 min, SPEC-003): 1 h = three
  // missed runs plus a quarter; ok:false (a step failed: payment, relay, row errors) alerts at once.
  { job: 'credits-worker', maxAgeHours: 1, failuresBeforeAlert: 2 },
  // Communication delivery worker (platform-communication Railway cron `communication-worker`, every 30 min,
  // `worker --until-empty`): 2 h = three missed runs plus half an hour; ok:false (startup or drain failed) alerts at once.
  { job: 'communication-worker', maxAgeHours: 2 },
  // Security posture monitor (platform-posture-monitor `posture` workflow, every 6 h at :23).
  // 13 h = one missed or delayed GitHub schedule run plus an hour; ok:false alerts at once.
  { job: 'posture-monitor', maxAgeHours: 13 },
  // Dependency vulnerability digest (platform-vuln-digest `digest` workflow, jobs queue daily at 01:17 UTC).
  // 30 h = one missed day plus six hours; ok:false (sweep, R2 or Telegram failed) alerts at once.
  { job: 'vuln-digest', maxAgeHours: 30 },
  // Attack detection (platform-security-signals `signals` workflow, jobs queue every 15 min, SPEC-001);
  // a good run heartbeats once an hour (KV write budget), a failed run every time.
  // 2 h = several missed or queued dispatches; ok:false (a source, R2 or Telegram failed) alerts at once.
  { job: 'security-signals', maxAgeHours: 2 },
  // External watchdog of this Worker (this repo's `watchdog` workflow, GitHub-hosted, hourly at :17,
  // SPEC-001). Each side watches the other. 6 h because GitHub often skips or delays hourly
  // schedule runs; it also catches GitHub turning the schedule off after 60 idle days.
  { job: 'monitor-watchdog', maxAgeHours: 6 },
  // Daily sweep of the static Vercel sites (SPEC-003, GitHub Actions 02:23 UTC).
  { job: 'static-sweep', maxAgeHours: 26 },
  // Homelab file server off-site backup (beelink CT 110 `files-backup.timer`, restic → R2
  // `homelab-files-backup`, daily 02:30 Asia/Bangkok). 26 h = one daily run plus two hours;
  // ok:false (backup, prune or check failed) alerts at once. Runbook: architecture-docs HOMELAB-FILE-SERVER.md.
  { job: 'files-backup', maxAgeHours: 26 },
  // Main workstation cron (WSL on MS-7D98, ai-stack bin/workstation-heartbeat.sh, hourly at :13): every
  // local job (rc-health, deploy-when-quota, activity-ledger, ai-role-report …) stops at once when Windows
  // reboots, since WSL starts only on an interactive logon. An ok run refreshes every 2 h (KV budget), so a
  // healthy record can be ~3 h old; it goes late at maxAge + refresh = 4 h, i.e. 2–4 h after the last run.
  // Added in the 2026-11-29 audit.
  { job: 'workstation-cron', maxAgeHours: 2, refreshHours: 2, since: '2026-11-29T14:00:00Z' },
  // Proxmox nodes are alive (platform-infra-kit `operations/platform/host-heartbeat`, systemd timer every
  // 30 min on beelink and asus-pve). The daily backup heartbeats above notice a dead beelink only after
  // 26-30 h, and asus-pve had no heartbeat at all. ok:false (failed systemd units, or the root or backup
  // disk over 90 %) alerts after two runs in a row. Same refresh rule as workstation-cron: a stopped
  // node alerts 2-4 h after its last run.
  { job: 'host-beelink', maxAgeHours: 2, refreshHours: 2, failuresBeforeAlert: 2, since: '2026-12-07T09:00:00Z' },
  { job: 'host-asus-pve', maxAgeHours: 2, refreshHours: 2, failuresBeforeAlert: 2, since: '2026-12-07T09:00:00Z' },
  { job: 'host-fedora', maxAgeHours: 2, refreshHours: 2, failuresBeforeAlert: 2, since: '2026-12-07T13:00:00Z' },
  { job: 'host-mac-mini', maxAgeHours: 2, refreshHours: 2, failuresBeforeAlert: 2, since: '2026-12-07T13:00:00Z' },
  // Second copy of the database backups (3-2-1): beelink host `db-backups-mirror.timer` copies R2
  // `db-backups` (still age-encrypted; the host has no decryption key) with a read-only token,
  // daily 03:30 Asia/Bangkok, copy-only so a wiped bucket cannot empty the mirror. 26 h = one daily
  // run plus two hours; ok:false (copy failed or a target has no fresh manifest) alerts at once.
  // Runbook: platform-db-backup docs/runbook.md "Second copy".
  { job: 'db-backup-mirror', maxAgeHours: 26 },
  // Second copy of the R2 data buckets (data lake, media, bot state): beelink host
  // `r2-buckets-mirror.timer` copies them with a read-only bucket-scoped token, daily 04:30
  // Asia/Bangkok, copy-only and versioned (changed objects keep the old copy 90 days). 30 h = one
  // daily run plus the unit's 4 h timeout plus two hours (the heartbeat is sent only when the run ends);
  // ok:false (copy or hash check failed for a bucket) alerts at once. since = first timer run
  // (11-29 21:30 UTC) minus one day. Runbook: platform-db-backup docs/runbook.md "Data buckets".
  { job: 'r2-buckets-mirror', maxAgeHours: 30, since: '2026-11-28T21:30:00Z' },
  // Weekly encrypted export of every Infisical secret (ai-stack `bin/secrets-export.sh`, workstation WSL cron
  // Sundays 03:10 Asia/Bangkok) to beelink /var/lib/secrets-export, age-encrypted to a key only the owner holds
  // offline. 8 days = one weekly run plus a day; ok:false (export, encrypt, upload or checksum failed) alerts at
  // once. since = first run (2026-12-06 20:10 UTC) minus one week.
  { job: 'secrets-export', maxAgeHours: 192, since: '2026-11-29T20:10:00Z' },
  // e-GP signed contracts → Bronze (data-lake-pipelines `deploy/homelab/gov-procurement`: Fedora homelab
  // systemd user timer daily 04:20 Asia/Bangkok, because opend.data.go.th answers 403 to GitHub-hosted
  // runners). 26 h = one daily run plus two hours; ok:false (API, storage, partial answer) alerts at once.
  { job: 'gov-procurement', maxAgeHours: 26 },
  // Weekly Thai e-GP digest on Telegram (same homelab, `gov-procurement-digest.timer`, Mondays 08:30
  // Asia/Bangkok). 8 days = one weekly run plus a day; ok:false (lake read or Telegram send failed) alerts at once.
  { job: 'gov-procurement-digest', maxAgeHours: 192 },
  // NSO Labour Force Survey tables → Bronze for the jobs Thai pay × growth page (data-lake-pipelines
  // `deploy/homelab/gov-procurement`, `nso-lfs.timer` daily 05:10 Asia/Bangkok; the NSO refuses GitHub-hosted
  // runners). 26 h = one daily run plus two hours; ok:false (NSO answered badly and the Bronze copy was used,
  // or no copy at all) alerts at once. First timed run 2026-12-01 05:10 Asia/Bangkok; since gives it a full window.
  { job: 'nso-lfs', maxAgeHours: 26, since: '2026-11-30T22:10:00Z' },
  // Official property datasets → Bronze → Gold marts (data-lake-pipelines `deploy/homelab/gov-procurement`,
  // `property-gov.timer` daily 05:40 Asia/Bangkok). ok:false names the step (property-gov:degraded,
  // property-marts, ...); the government hosts often refuse a run, so two failed runs in a row before the alert.
  { job: 'property-gov', maxAgeHours: 26, failuresBeforeAlert: 2, since: '2026-12-07T22:40:00Z' },
  // Property appraisal site build and deploy (data-lake-pipelines property-bi.yml, GitHub schedule 01:00 UTC; the
  // last job `heartbeat` reports the site job's result). 26 h = one daily run plus two hours.
  { job: 'property-bi', maxAgeHours: 26, since: '2026-12-08T01:00:00Z' },
  // Weekly Thai remote-jobs report on Telegram (data-lake-pipelines `deploy/homelab/jobs-weekly-report`, same
  // homelab, Mondays 08:45 Asia/Bangkok). 8 days = one weekly run plus a day; ok:false (Gold read, lake write
  // or Telegram send failed) alerts at once.
  // First run expected Monday 2026-12-07 08:45 Asia/Bangkok (after the owner-approved install); since is set one
  // week earlier so a run that never starts alerts a day after that first run (since + 192 h), not a week later.
  { job: 'jobs-weekly-report', maxAgeHours: 192, since: '2026-11-30T01:45:00Z' },
  // AI gateway fallback watch (platform-ai-gateway-api `fallback-watch` workflow, mode activity, jobs queue
  // hourly at :12): 3 h = two missed runs plus an hour; an ok run refreshes every 2 h (KV budget);
  // ok:false (status unreadable or Telegram refused) alerts at once. The fallback alert itself is its own Telegram.
  { job: 'ai-fallback-watch', maxAgeHours: 3, refreshHours: 2, since: '2026-11-29T16:00:00Z' },
  // Weekly Groq path probe (same workflow, mode probe, jobs queue Mondays 01:42 UTC). 8 days = one weekly run
  // plus a day; ok:false (the fallback no longer answers) alerts at once, besides the workflow's own Telegram.
  { job: 'ai-fallback-probe', maxAgeHours: 192, since: '2026-11-23T01:42:00Z' },
]);

// Two cron triggers split the targets (by a hash of the name, so adding a target never moves the
// others: TD-004) so each invocation stays well under the free plan's
// 50-subrequest limit (checks + one Telegram message).
export const SHARDS = 2;
