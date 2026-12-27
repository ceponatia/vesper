/** Player intent and scene candidates shared by the two Chat readers. */
export type ActivitySignal =
  | "disclose" | "praise" | "dislike" | "askFirst" | "ask" | "discuss" | "yes" | "decline"
  | "start" | "finish" | "stop" | "hold"
  | "private" | "public" | "support" | "close" | "together" | "apart" | "back" | "busy" | "pause" | "rub";
