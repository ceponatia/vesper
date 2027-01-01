

interface CommandOutcome {
  status: string;
  code?: string;
  publicReason?: string;
  legalAlternativeCommandTypes?: readonly string[];
}

/** The HTTP result a command resolves to — recorded verbatim for idempotent replay. */
export interface CommandHttpResult {
  status: number;
  body: unknown;
}

export const httpOk = (body: unknown, status = 200): CommandHttpResult => ({ status, body });
export const httpError = (code: string, message: string, status: number): CommandHttpResult => ({
  status,
  body: { error: { code, message } },
});

/**
 * The PUBLIC refusal face in the `ok` channel (HTTP 200), so the card reads
 * `publicReason` + `legalAlternatives` instead of a flattened HTTP-error body.
 * Shared by every card-facing composite (travel / give_item / do_activity) —
 * the card is the first real refusal consumer and needs the structured shape.
 */
export function publicRefusal(outcome: CommandOutcome): CommandHttpResult {
  return httpOk({
    status: "rejected",
    code: outcome.code,
    publicReason: outcome.publicReason,
    legalAlternatives: [...(outcome.legalAlternativeCommandTypes ?? [])],
  });
}

export function respond(outcome: CommandOutcome): CommandHttpResult {
  if (outcome.status === "accepted") return httpOk({ status: "accepted" });
  if (outcome.status === "rejected") {
    return httpOk(
      {
        status: "rejected",
        code: outcome.code,
        publicReason: outcome.publicReason,
        legalAlternatives: outcome.legalAlternativeCommandTypes ?? [],
      },
      409,
    );
  }
  return httpError("sim_conflict", "the world moved; try again", 409);
}
