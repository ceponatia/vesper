import type { ContextAction } from "@vesper/simulation-core/contracts/activities";
import type { ContextReader } from "@/contracts/turns/chat-contextual-reader";

/** Only the ideal-reader integration harness supplies these authored facts.
 * No environment switch, client parameter, or provider can enable the pilot. */
export interface ContextualPilot {
  reader: ContextReader;
  access: ContextAction[];
  interests: ContextAction[];
  goal?: ContextAction;
  occupied: boolean;
  permitted: boolean;
}

export function contextualPilot(): ContextualPilot | undefined {
  return undefined;
}
