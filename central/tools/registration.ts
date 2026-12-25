// Read-only readiness, target verification and exact registration reconciliation
// for cc/central/tools/register.ts. This module issues SELECTs only; it never
// mutates a row. Reports contain booleans, counts, field labels and non-secret
// digests, never credentials, owner hashes, scope values or business names.

export type Queryable = {
  query(sql: string, params?: any[]): Promise<{rows: any[]; rowCount: number | null}>
}

export type Scope = Record<string, string>

export type RegistrationRow = {
  id: string
  scope: Scope
  business: string
  owner_hash: string
  release_hash: string
  media_hash: string
  key_box: string
  key_hash: string
  epoch: string | number
  active: boolean
}

export type ExpectedRegistration = {
  id: string
  scope: Scope
  business: string
  owner_hash: string
  release_hash: string
  media_hash: string
  key_hash: string
}

export type ExistingState =
  | {state: 'absent'}
  | {state: 'matching'}
  | {state: 'conflict'; differences: string[]}

export const RUNTIME_ROLE = 'ats_runtime'

export const SCOPE_FIELDS: string[] = [
  'installationId', 'tenantId', 'companyId', 'locationId', 'workspaceId',
  'origin', 'permissionRevision'
]

export const REQUIRED_TABLES: string[] = [
  'installations', 'requests', 'launches', 'sessions', 'upload_parts',
  'campaign_history', 'operations', 'pages', 'guide_libraries', 'guide_sidecars'
]

// Exact columns used by schema.sql. A missing column, or a wrong data type,
// means this is not the reviewed Skill 87 schema; no write should be tried.
export const REQUIRED_COLUMNS: Record<string, Record<string, string>> = {
  installations: {
    id: 'text', scope: 'jsonb', business: 'text', owner_hash: 'text',
    release_hash: 'text', media_hash: 'text', key_box: 'text', key_hash: 'text',
    epoch: 'bigint', active: 'boolean'
  },
  requests: {installation: 'text', nonce: 'text', expires: 'timestamp with time zone'},
  launches: {
    code_hash: 'text', installation: 'text', epoch: 'bigint', sealed: 'text',
    expires: 'timestamp with time zone'
  },
  sessions: {
    token_hash: 'text', installation: 'text', epoch: 'bigint', tab_hash: 'text',
    sealed: 'text', expires: 'timestamp with time zone'
  },
  upload_parts: {
    session: 'text', upload: 'uuid', part: 'smallint', sealed: 'text',
    expires: 'timestamp with time zone'
  },
  campaign_history: {
    installation: 'text', campaign: 'uuid', revision: 'bigint',
    content_hash: 'text', snapshot: 'text', recorded: 'timestamp with time zone'
  },
  operations: {
    installation: 'text', op: 'uuid', action: 'text', request_hash: 'text',
    created: 'timestamp with time zone', status: 'integer', receipt: 'text'
  },
  pages: {
    installation: 'text', run: 'uuid', input_hash: 'text', fragment: 'text',
    created: 'timestamp with time zone'
  },
  guide_libraries: {
    location_id: 'text', index_hash: 'text', index_bytes: 'bytea', receipt: 'jsonb'
  },
  guide_sidecars: {
    location_id: 'text', index_hash: 'text', name: 'text', content: 'bytea'
  }
}

export const REQUIRED_INDEXES: Record<string, string> = {
  one_cc: "scope->>'origin'",
  one_tenant: "scope->>'tenantId'",
  one_location: "scope->>'locationId'"
}

export type ReadinessOptions = {
  databaseUrl: string
  expectedHost?: string
  expectedDatabase?: string
}

export type ReadinessReport = {
  ready: boolean
  target: {
    host: string
    database: string
    operatorRole: string
    tls: boolean
    direct: boolean
    expectedHostMatched: boolean | null
    expectedDatabaseMatched: boolean | null
    urlDatabaseMatched: boolean
  }
  schema: {
    publicTables: number
    missingTables: string[]
    columnProblems: string[]
    missingIndexes: string[]
  }
  roles: {
    runtimeRolePresent: boolean
    runtimeCanLogin: boolean
    runtimeSuperuser: boolean
    runtimeCanSelectInstallations: boolean
    runtimeCanInsertInstallations: boolean
    runtimeCanWriteInstallations: boolean
    runtimeCanReadGuides: boolean
    runtimeCanWriteGuideCatalog: boolean
    runtimeCanReadApplicationTables: boolean
    runtimeLoginMembers: number
    operatorIsRuntime: boolean
    operatorMemberOfRuntime: boolean
    operatorSuperuser: boolean
    operatorCanSelectInstallations: boolean
    operatorCanInsertInstallations: boolean
    operatorCanUpdateInstallations: boolean
    operatorCanDeleteInstallations: boolean
    operatorCanDeleteSessions: boolean
    operatorCanDeleteLaunches: boolean
  }
  failures: string[]
  warnings: string[]
}

// Exact comparison of every signed field. keyBoxMatches, when supplied, checks
// that the ciphertext decrypts to the same portal payload that add would seal.
// Differences are reported as field labels only; no stored values are echoed.
export function reconcileExisting(
  rows: RegistrationRow[],
  expected: ExpectedRegistration,
  keyBoxMatches?: (row: RegistrationRow) => boolean
): ExistingState {
  const sameId = rows.find(row => row.id === expected.id)
  const duplicates = new Set<string>()
  for (const field of ['origin', 'tenantId', 'locationId']) {
    if (rows.some(row => row.id !== expected.id && row.scope?.[field] === expected.scope[field])) {
      duplicates.add('unique.' + field)
    }
  }
  if (rows.some(row => row.id !== expected.id && row.key_hash === expected.key_hash)) {
    duplicates.add('unique.key_hash')
  }
  if (!sameId) {
    if (!duplicates.size) return {state: 'absent'}
    return {state: 'conflict', differences: [...duplicates].sort()}
  }
  const differences = new Set<string>(duplicates)
  const scope = sameId.scope
  if (scope && typeof scope === 'object' && !Array.isArray(scope)) {
    for (const field of SCOPE_FIELDS) {
      if (scope[field] !== expected.scope[field]) differences.add('scope.' + field)
    }
    if (Object.keys(scope).some(field => !SCOPE_FIELDS.includes(field))) differences.add('scope.extra')
  } else {
    differences.add('scope')
  }
  if (sameId.business !== expected.business) differences.add('business')
  if (sameId.owner_hash !== expected.owner_hash) differences.add('owner_hash')
  if (sameId.release_hash !== expected.release_hash) differences.add('release_hash')
  if (sameId.media_hash !== expected.media_hash) differences.add('media_hash')
  if (sameId.key_hash !== expected.key_hash) differences.add('key_hash')
  if (sameId.active !== true) differences.add('active')
  if (keyBoxMatches && !keyBoxMatches(sameId)) differences.add('key_box')
  if (differences.size) return {state: 'conflict', differences: [...differences].sort()}
  return {state: 'matching'}
}

// Select only rows that could collide with this exact signed registration:
// same installation id, or the three unique scope fields. Scope is pinned to
// the signed values; an unrelated row can never make add look 'matching'.
export async function loadRelatedRows(q: Queryable, expected: ExpectedRegistration): Promise<RegistrationRow[]> {
  const result = await q.query(
    'SELECT id,scope,business,owner_hash,release_hash,media_hash,key_box,key_hash,epoch,active ' +
    'FROM installations ' +
    "WHERE id=$1 OR scope->>'origin'=$2 OR scope->>'tenantId'=$3 OR scope->>'locationId'=$4 OR key_hash=$5 " +
    'ORDER BY id',
    [expected.id, expected.scope.origin, expected.scope.tenantId, expected.scope.locationId, expected.key_hash]
  )
  return result.rows as RegistrationRow[]
}

function tablePrivileges(q: Queryable, role: string) {
  return q.query(
    "SELECT c.relname AS name, " +
    "has_table_privilege($1::text, c.oid, 'SELECT') AS sel, " +
    "has_table_privilege($1::text, c.oid, 'INSERT') AS ins, " +
    "has_table_privilege($1::text, c.oid, 'UPDATE') AS upd, " +
    "has_table_privilege($1::text, c.oid, 'DELETE') AS del, " +
    "has_table_privilege($1::text, c.oid, 'TRUNCATE') AS trunc " +
    'FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace ' +
    "WHERE n.nspname='public' AND c.relkind='r' AND c.relname = ANY($2::text[])",
    [role, REQUIRED_TABLES]
  )
}

function privilegeMap(rows: any[]) {
  const map: Record<string, {select: boolean; insert: boolean; update: boolean; delete: boolean; truncate: boolean}> = {}
  for (const row of rows) {
    map[row.name] = {
      select: row.sel === true, insert: row.ins === true, update: row.upd === true,
      delete: row.del === true, truncate: row.trunc === true
    }
  }
  return map
}

function verifiedClientTls(q: Queryable): boolean {
  // Neon terminates TLS at its proxy; pg_stat_ssl.ssl reflects the proxy->compute
  // leg and is false even when the client connection is encrypted. Accept an
  // explicitly verified Node TLS socket (TLS >= 1.2, certificate authorized).
  const stream = (q as Queryable & {connection?: {stream?: {encrypted?: boolean; authorized?: boolean; getProtocol?: () => string | null}}}).connection?.stream
  return stream?.encrypted === true && stream?.authorized === true &&
    typeof stream.getProtocol === 'function' && /^TLSv/.test(stream.getProtocol() ?? '')
}

export async function inspectReadiness(q: Queryable, options: ReadinessOptions): Promise<ReadinessReport> {
  const failures: string[] = []
  const warnings: string[] = []
  let url: URL
  try { url = new URL(options.databaseUrl) } catch { throw new Error('invalid DATABASE_URL') }
  const host = url.hostname
  // pg / pg-connection-string honours ?host= and ?port=; never verify a URL
  // whose text host differs from the connection host. The operator tool
  // rejects any non-empty query string before it connects (see register.ts).
  if (url.search) failures.push('database_url_query')
  const urlDatabase = decodeURIComponent(url.pathname.replace(/^\/+/, ''))
  const direct = !host.split('.')[0].endsWith('-pooler')

  const targetRow = (await q.query(
    "SELECT current_database() AS database, current_user AS operator_role, " +
    '(SELECT ssl FROM pg_stat_ssl WHERE pid=pg_backend_pid()) AS tls'
  )).rows[0] || {}
  const database = String(targetRow.database ?? '')
  const operatorRole = String(targetRow.operator_role ?? '')
  const tls = targetRow.tls === true || verifiedClientTls(q)
  const expectedHostMatched = options.expectedHost ? host.toLowerCase() === options.expectedHost.toLowerCase() : null
  const expectedDatabaseMatched = options.expectedDatabase ? database === options.expectedDatabase : null
  const urlDatabaseMatched = urlDatabase ? urlDatabase === database : true

  if (!tls) failures.push('target.tls')
  if (!direct) failures.push('target.pooler_endpoint')
  if (expectedHostMatched === false) failures.push('target.host_mismatch')
  if (expectedDatabaseMatched === false) failures.push('target.database_mismatch')
  if (urlDatabase && !urlDatabaseMatched) failures.push('target.url_database_mismatch')
  if (!options.expectedHost || !options.expectedDatabase) failures.push('target.unpinned')
  if (!urlDatabase) warnings.push('target.url_database_unspecified')

  const tableRows = (await q.query(
    "SELECT table_name FROM information_schema.tables WHERE table_schema='public' AND table_type='BASE TABLE'"
  )).rows
  const tables = new Set<string>(tableRows.map(row => String(row.table_name)))
  const missingTables = REQUIRED_TABLES.filter(table => !tables.has(table))
  const columnRows = (await q.query(
    "SELECT table_name, column_name, data_type FROM information_schema.columns WHERE table_schema='public'"
  )).rows
  const actualColumns: Record<string, Record<string, string>> = {}
  for (const row of columnRows) {
    const table = String(row.table_name)
    if (!actualColumns[table]) actualColumns[table] = {}
    actualColumns[table][String(row.column_name)] = String(row.data_type)
  }
  const columnProblems: string[] = []
  for (const table of REQUIRED_TABLES) {
    if (!tables.has(table)) continue
    for (const [column, type] of Object.entries(REQUIRED_COLUMNS[table])) {
      if (actualColumns[table]?.[column] !== type) columnProblems.push(table + '.' + column)
    }
  }
  const indexRows = (await q.query(
    "SELECT indexname, indexdef FROM pg_indexes WHERE schemaname='public' AND tablename='installations'"
  )).rows
  const missingIndexes: string[] = []
  for (const [name, expression] of Object.entries(REQUIRED_INDEXES)) {
    const found = indexRows.find(row => row.indexname === name)
    const definition = found ? String(found.indexdef) : ''
    const compact = definition.replace(/\s+/g, '')
    if (!found || !/UNIQUE/i.test(definition) || !compact.toLowerCase().includes(expression.toLowerCase())) {
      missingIndexes.push(name)
    }
  }
  if (missingTables.length) failures.push('schema.missing_tables')
  if (columnProblems.length) failures.push('schema.column_problems')
  if (missingIndexes.length) failures.push('schema.missing_indexes')

  const roleRows = (await q.query(
    'SELECT rolname, rolcanlogin, rolsuper, rolcreatedb, rolcreaterole, rolbypassrls ' +
    'FROM pg_roles WHERE rolname = ANY($1::text[])', [[RUNTIME_ROLE, operatorRole]]
  )).rows
  const runtime = roleRows.find(row => row.rolname === RUNTIME_ROLE)
  const operator = roleRows.find(row => row.rolname === operatorRole)
  const runtimeRolePresent = Boolean(runtime)
  const runtimeSuperuser = Boolean(runtime && (runtime.rolsuper || runtime.rolcreatedb || runtime.rolcreaterole || runtime.rolbypassrls))
  const runtimeCanLogin = Boolean(runtime?.rolcanlogin)
  const operatorSuperuser = Boolean(operator?.rolsuper)

  let runtimePriv: ReturnType<typeof privilegeMap> = {}
  if (runtimeRolePresent) runtimePriv = privilegeMap((await tablePrivileges(q, RUNTIME_ROLE)).rows)
  const operatorPriv = privilegeMap((await tablePrivileges(q, operatorRole)).rows)
  const rt = (name: string) => runtimePriv[name] || {select: false, insert: false, update: false, delete: false, truncate: false}
  const op = (name: string) => operatorPriv[name] || {select: false, insert: false, update: false, delete: false, truncate: false}

  let operatorMemberOfRuntime = false
  let runtimeLoginMembers = 0
  if (runtimeRolePresent) {
    operatorMemberOfRuntime = ((await q.query(
      'WITH RECURSIVE m(roleid) AS (' +
      ' SELECT a.roleid FROM pg_auth_members a JOIN pg_roles u ON u.oid=a.member WHERE u.rolname=$1' +
      ' UNION SELECT a.roleid FROM pg_auth_members a JOIN m ON a.member=m.roleid)' +
      ' SELECT count(*)::int AS n FROM m JOIN pg_roles r ON r.oid=m.roleid WHERE r.rolname=$2',
      [operatorRole, RUNTIME_ROLE]
    )).rows[0]?.n ?? 0) > 0
    runtimeLoginMembers = Number((await q.query(
      'SELECT count(*)::int AS n FROM pg_auth_members a JOIN pg_roles r ON r.oid=a.member ' +
      'WHERE a.roleid=(SELECT oid FROM pg_roles WHERE rolname=$1) AND r.rolcanlogin AND NOT r.rolsuper',
      [RUNTIME_ROLE]
    )).rows[0]?.n ?? 0)
  }

  const runtimeCanSelectInstallations = rt('installations').select
  const runtimeCanInsertInstallations = rt('installations').insert
  const runtimeCanWriteInstallations = rt('installations').update || rt('installations').delete || rt('installations').truncate
  const runtimeCanReadGuides = rt('guide_libraries').select && rt('guide_sidecars').select
  const runtimeCanWriteGuideCatalog = ['guide_libraries', 'guide_sidecars'].some(name => {
    const p = rt(name); return p.insert || p.update || p.delete || p.truncate
  })
  const runtimeCanReadApplicationTables = REQUIRED_TABLES.every(name => rt(name).select)
  const operatorIsRuntime = operatorRole === RUNTIME_ROLE
  const operatorCanSelectInstallations = op('installations').select
  const operatorCanInsertInstallations = op('installations').insert
  const operatorCanUpdateInstallations = op('installations').update
  const operatorCanDeleteInstallations = op('installations').delete
  const operatorCanDeleteSessions = op('sessions').delete
  const operatorCanDeleteLaunches = op('launches').delete

  if (!runtimeRolePresent) {
    failures.push('roles.runtime_role_missing')
  } else {
    if (runtimeSuperuser) failures.push('roles.runtime_role_elevated')
    if (runtimeCanLogin) warnings.push('roles.runtime_role_can_login')
    if (!runtimeCanSelectInstallations) failures.push('roles.runtime_cannot_select_installations')
    if (runtimeCanInsertInstallations) failures.push('roles.runtime_can_insert_installations')
    if (runtimeCanWriteInstallations) failures.push('roles.runtime_can_write_installations')
    if (runtimeCanWriteGuideCatalog) failures.push('roles.runtime_can_write_guide_catalog')
    if (!runtimeCanReadGuides) failures.push('roles.runtime_cannot_read_guides')
    if (!runtimeCanReadApplicationTables) failures.push('roles.runtime_missing_table_read')
    if (!runtimeLoginMembers) warnings.push('roles.no_runtime_login_member')
  }
  if (operatorIsRuntime) failures.push('roles.operator_is_runtime')
  if (operatorMemberOfRuntime) failures.push('roles.operator_member_of_runtime')
  if (!operatorCanSelectInstallations) failures.push('roles.operator_cannot_select_installations')
  if (!operatorCanInsertInstallations) failures.push('roles.operator_cannot_insert_installations')
  if (!operatorCanUpdateInstallations) failures.push('roles.operator_cannot_update_installations')
  if (!operatorCanDeleteSessions) failures.push('roles.operator_cannot_delete_sessions')
  if (!operatorCanDeleteLaunches) failures.push('roles.operator_cannot_delete_launches')
  if (operatorSuperuser) warnings.push('roles.operator_superuser')

  return {
    ready: failures.length === 0,
    target: {host, database, operatorRole, tls, direct, expectedHostMatched, expectedDatabaseMatched, urlDatabaseMatched},
    schema: {publicTables: tables.size, missingTables, columnProblems, missingIndexes},
    roles: {
      runtimeRolePresent, runtimeCanLogin, runtimeSuperuser,
      runtimeCanSelectInstallations, runtimeCanInsertInstallations, runtimeCanWriteInstallations,
      runtimeCanReadGuides, runtimeCanWriteGuideCatalog, runtimeCanReadApplicationTables,
      runtimeLoginMembers, operatorIsRuntime, operatorMemberOfRuntime, operatorSuperuser,
      operatorCanSelectInstallations, operatorCanInsertInstallations, operatorCanUpdateInstallations,
      operatorCanDeleteInstallations, operatorCanDeleteSessions, operatorCanDeleteLaunches
    },
    failures, warnings
  }
}
