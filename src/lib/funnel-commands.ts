/**
 * funnel-commands.ts (F52) — the command names the actions route accepts, one list.
 *
 * These are the five commands that run with no model call: the engine's no-model
 * registry (F09) over the frozen actions.json. The list may be a part of the
 * engine's registry and never more — a box updates at different times and a new
 * command is registered in the engine first. A test keeps its own copy of the
 * engine registry's names and fails when this list holds a name it lacks.
 *
 * A name not on this list is refused by the actions route before anything is
 * recorded. The small input checks below mirror the engine's own schema for the
 * five, so a queued Command is one the engine's dispatcher will accept.
 */

/** The one list the actions route accepts. */
export const FUNNEL_COMMANDS = [
  'campaign.set_mode',
  'page.change_text',
  'page.undo',
  'approval.ask',
  'approval.act',
] as const;
export type FunnelCommandName = (typeof FUNNEL_COMMANDS)[number];

export function isFunnelCommand(value: unknown): value is FunnelCommandName {
  return typeof value === 'string' && (FUNNEL_COMMANDS as readonly string[]).includes(value);
}

const ID = /^[A-Za-z0-9_][A-Za-z0-9_.:-]{0,127}$/;
const ACTION_NAME = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/;
const TIME = /^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9]Z$/;
const CURRENCY = /^[A-Z]{3}$/;

export const FUNNEL_WORKING_MODES = ['do_it_for_me', 'drive_it_myself'] as const;
export const FUNNEL_APPROVAL_KINDS = [
  'plan_build',
  'paid_asset_budget',
  'publish',
  'automation_write',
  'traffic_routing',
  'paid_launch',
  'report_delivery',
] as const;
export const FUNNEL_OBJECT_KINDS = [
  'campaign', 'offer', 'audience_plan', 'destination', 'page', 'code_block', 'form', 'field', 'tag', 'workflow',
  'ad_set', 'creative', 'picture', 'quiz', 'question', 'report', 'experiment', 'decision', 'approval', 'release',
  'binding', 'budget', 'funnel', 'contact_record', 'job',
] as const;

const isId = (v: unknown): v is string => typeof v === 'string' && ID.test(v);
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isLine = (v: unknown): v is string =>
  typeof v === 'string' && v.length >= 1 && v.length <= 300 && !/[\r\n]/.test(v);
const isTime = (v: unknown): v is string => typeof v === 'string' && TIME.test(v);
const isPosInt = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 1;
const isNonNegInt = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0;

/** Objects whose keys must be exactly `keys` (the frozen schemas close every object). */
function onlyKeys(obj: Record<string, unknown>, keys: readonly string[]): string | null {
  const extra = Object.keys(obj).find((k) => !keys.includes(k));
  return extra ? `unexpected field ${extra}` : null;
}

function checkApprovalRequest(raw: unknown): string | null {
  if (!isObj(raw)) return 'request must be an object';
  const wrong = onlyKeys(raw, ['kind', 'action', 'object', 'plan', 'audience', 'amount', 'expires_at', 'undo']);
  if (wrong) return `request: ${wrong}`;
  if (!(FUNNEL_APPROVAL_KINDS as readonly unknown[]).includes(raw.kind)) {
    return `request.kind must be one of ${FUNNEL_APPROVAL_KINDS.join(', ')}`;
  }
  if (typeof raw.action !== 'string' || !ACTION_NAME.test(raw.action)) return 'request.action must be an action name';
  if (!isObj(raw.object)) return 'request.object must be an object';
  const objectWrong = onlyKeys(raw.object, ['kind', 'id', 'revision']);
  if (objectWrong) return `request.object: ${objectWrong}`;
  if (!(FUNNEL_OBJECT_KINDS as readonly unknown[]).includes(raw.object.kind)) return 'request.object.kind is not an object kind';
  if (!isId(raw.object.id)) return 'request.object.id must be an id';
  if (raw.object.revision !== undefined && !isPosInt(raw.object.revision)) return 'request.object.revision must be a positive integer';
  if (!isLine(raw.plan)) return 'request.plan must be one plain line';
  if (!isLine(raw.audience)) return 'request.audience must be one plain line';
  if (!isLine(raw.undo)) return 'request.undo must be one plain line';
  if (!isTime(raw.expires_at)) return 'request.expires_at must be a UTC time';
  if (raw.amount !== null) {
    if (!isObj(raw.amount)) return 'request.amount must be money or null';
    const amountWrong = onlyKeys(raw.amount, ['amount_minor', 'currency']);
    if (amountWrong) return `request.amount: ${amountWrong}`;
    if (!isNonNegInt(raw.amount.amount_minor)) return 'request.amount.amount_minor must be a non-negative integer';
    if (typeof raw.amount.currency !== 'string' || !CURRENCY.test(raw.amount.currency)) return 'request.amount.currency must be a three-letter code';
  }
  return null;
}

/**
 * Checks one action's inputs against the frozen schema for that action.
 * Returns null when they fit, or one plain line naming the first problem.
 */
export function checkFunnelCommandInputs(action: FunnelCommandName, inputs: unknown): string | null {
  if (!isObj(inputs)) return 'inputs must be an object';
  switch (action) {
    case 'campaign.set_mode': {
      const wrong = onlyKeys(inputs, ['working_mode']);
      if (wrong) return `inputs: ${wrong}`;
      if (!(FUNNEL_WORKING_MODES as readonly unknown[]).includes(inputs.working_mode)) {
        return `inputs.working_mode must be one of ${FUNNEL_WORKING_MODES.join(', ')}`;
      }
      return null;
    }
    case 'approval.act': {
      const wrong = onlyKeys(inputs, ['approval_id']);
      if (wrong) return `inputs: ${wrong}`;
      return isId(inputs.approval_id) ? null : 'inputs.approval_id must be an id';
    }
    case 'approval.ask': {
      const wrong = onlyKeys(inputs, ['request']);
      if (wrong) return `inputs: ${wrong}`;
      const problem = checkApprovalRequest(inputs.request);
      return problem ? `inputs.${problem}` : null;
    }
    case 'page.change_text': {
      const wrong = onlyKeys(inputs, ['page_key', 'version', 'revision', 'offset', 'old_text', 'new_text']);
      if (wrong) return `inputs: ${wrong}`;
      if (!isId(inputs.page_key)) return 'inputs.page_key must be an id';
      if (inputs.version !== 'A' && inputs.version !== 'B') return 'inputs.version must be A or B';
      if (!isPosInt(inputs.revision)) return 'inputs.revision must be a positive integer';
      if (inputs.offset !== null && !isNonNegInt(inputs.offset)) return 'inputs.offset must be a non-negative integer or null';
      if (typeof inputs.old_text !== 'string' || inputs.old_text.length < 1) return 'inputs.old_text must be text';
      if (typeof inputs.new_text !== 'string' || inputs.new_text.length < 1) return 'inputs.new_text must be text';
      return null;
    }
    case 'page.undo': {
      const wrong = onlyKeys(inputs, ['page_key', 'version', 'revision', 'undo_point']);
      if (wrong) return `inputs: ${wrong}`;
      if (!isId(inputs.page_key)) return 'inputs.page_key must be an id';
      if (inputs.version !== 'A' && inputs.version !== 'B') return 'inputs.version must be A or B';
      if (!isPosInt(inputs.revision)) return 'inputs.revision must be a positive integer';
      if (!isPosInt(inputs.undo_point)) return 'inputs.undo_point must be a positive integer';
      return null;
    }
  }
}

/**
 * The target a queued command changes, worked out from its action and inputs,
 * the way the engine's dispatcher works it out. Null when the inputs cannot name one.
 */
export function funnelCommandTarget(
  action: FunnelCommandName,
  runId: string,
  inputs: Record<string, unknown>,
): { kind: string; id: string } | null {
  switch (action) {
    case 'campaign.set_mode':
      return { kind: 'campaign', id: runId };
    case 'approval.act':
      return isId(inputs.approval_id) ? { kind: 'approval', id: inputs.approval_id } : null;
    case 'approval.ask': {
      const request = isObj(inputs.request) ? inputs.request : null;
      const object = request && isObj(request.object) ? request.object : null;
      return object && typeof object.kind === 'string' && isId(object.id)
        ? { kind: object.kind, id: object.id }
        : null;
    }
    case 'page.change_text':
    case 'page.undo':
      return isId(inputs.page_key) && (inputs.version === 'A' || inputs.version === 'B')
        ? { kind: 'page', id: `${runId}:${inputs.page_key}:${inputs.version}` }
        : null;
  }
}

export { isId as isFunnelId, isObj as isFunnelObject };
