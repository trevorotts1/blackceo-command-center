/**
 * F120 — Command Center: the door forwarder (CC4).
 *
 * A local caller (Skill 86 or claude-nine) hands this route one of the six
 * frozen interface calls of the app contract (docs/CONTRACT.md section 6, F97's
 * POST /api/v1/doors). The shapes below mirror F64's `interfaceCallSchema` so a
 * malformed call, a caller-supplied company, or anything outside the six is
 * refused before the box signs or sends it. Nothing is added to the call.
 */
import { z } from 'zod';

export const FUNNEL_STUDIO_DOOR_ROUTE = '/api/funnel-studio/door';
export const FUNNEL_STUDIO_DOORS_APP_PATH = '/api/v1/doors';

/** The exact six calls of Design 7; no call that decides an approval is here. */
export const FUNNEL_STUDIO_INTERFACE_CALLS = [
  'start_chat',
  'read_chat',
  'answer_question',
  'owner_link',
  'read_events',
  'transfer_campaign',
] as const;

export type FunnelStudioInterfaceCallName = (typeof FUNNEL_STUDIO_INTERFACE_CALLS)[number];

export const FUNNEL_STUDIO_APP_UNREACHABLE_MESSAGE =
  'The app cannot be reached right now. Your work is saved there. Try again in a few minutes.';

const ID_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9_.:-]{0,127}$/;
const TIME_PATTERN =
  /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])T([01]\d|2[0-3]):[0-5]\d:[0-5]\dZ$/;

const idSchema = z.string().regex(ID_PATTERN, 'must be an opaque id');
const timeSchema = z.string().regex(TIME_PATTERN, 'must be UTC time YYYY-MM-DDTHH:MM:SSZ');
const textSchema = z.string().min(1).max(20000);
const doorSchema = z.enum(['chat', 'app', 'claude-nine', 'schedule']);
const sha256Schema = z.string().regex(/^[0-9a-f]{64}$/, 'must be a lowercase SHA-256 hex digest');

const moveFileSchema = z
  .strictObject({
    version: z.literal(1),
    from: z.enum(['box', 'app']),
    to: z.enum(['box', 'app']),
    company_id: idSchema,
    exported_at: timeSchema,
    campaigns: z.array(z.record(idSchema, z.unknown())),
    digest: sha256Schema,
  })
  .refine((file) => file.from !== file.to, { message: 'from and to name the two different sides' });

const callBase = {
  version: z.literal(1),
  request_key: idSchema,
  door: doorSchema,
};

const interfaceCallSchema = z
  .discriminatedUnion('call', [
    z.strictObject({
      ...callBase,
      call: z.literal('start_chat'),
      chat_id: idSchema.nullable(),
      words: textSchema,
      page_ref: idSchema.nullable(),
    }),
    z.strictObject({
      ...callBase,
      call: z.literal('read_chat'),
      chat_id: idSchema,
    }),
    z.strictObject({
      ...callBase,
      call: z.literal('answer_question'),
      chat_id: idSchema,
      question_id: idSchema,
      answer: textSchema,
      choice_index: z.number().int().min(0).nullable(),
    }),
    z.strictObject({
      ...callBase,
      call: z.literal('owner_link'),
    }),
    z.strictObject({
      ...callBase,
      call: z.literal('read_events'),
      after: idSchema.nullable(),
      run_id: idSchema.nullable(),
    }),
    z.strictObject({
      ...callBase,
      call: z.literal('transfer_campaign'),
      direction: z.enum(['import', 'export']),
      run_id: idSchema,
      move_file: moveFileSchema.nullable(),
    }),
  ])
  .superRefine((call, ctx) => {
    if (call.call === 'transfer_campaign') {
      if (call.direction === 'import' && call.move_file === null) {
        ctx.addIssue({ code: 'custom', message: 'an import carries a move file' });
      }
      if (call.direction === 'export' && call.move_file !== null) {
        ctx.addIssue({ code: 'custom', message: 'an export asks for a move file' });
      }
    }
  });

export type FunnelStudioInterfaceCall = z.infer<typeof interfaceCallSchema>;

export type DoorCallCheck =
  | { ok: true; call: FunnelStudioInterfaceCall }
  | { ok: false; status: number; refusal: string; message: string };

/**
 * Check one local caller's body against the frozen six-call contract. The
 * company is never accepted from the body; the pairing supplies it.
 */
export function checkFunnelStudioDoorCall(raw: unknown): DoorCallCheck {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, status: 400, refusal: 'door_call_malformed', message: 'Send one JSON call body.' };
  }
  const body = raw as Record<string, unknown>;
  if ('company_id' in body) {
    return {
      ok: false,
      status: 400,
      refusal: 'door_company_from_pairing',
      message: 'The company comes from the pairing, never from the body.',
    };
  }
  if (typeof body.call !== 'string') {
    return { ok: false, status: 400, refusal: 'door_call_malformed', message: 'Send one JSON call body.' };
  }
  if (!(FUNNEL_STUDIO_INTERFACE_CALLS as readonly string[]).includes(body.call)) {
    return {
      ok: false,
      status: 400,
      refusal: 'door_call_not_allowed',
      message: 'Only the six Funnel Studio interface calls can be forwarded. No call that decides an approval can be forwarded.',
    };
  }
  const parsed = interfaceCallSchema.safeParse(body);
  if (!parsed.success) {
    return {
      ok: false,
      status: 400,
      refusal: 'door_call_malformed',
      message: 'The call is not one of the six version 1 calls.',
    };
  }
  return { ok: true, call: parsed.data };
}
