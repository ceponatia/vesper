/** Player intent and scene candidates shared by the two Chat readers. */
export type ActivitySignal =
  | "disclose" | "retractInterest" | "praise" | "dislike" | "askFirst" | "retractAskFirst"
  | "ask" | "discuss" | "yes" | "decline"
  | "start" | "finish" | "stop" | "hold"
  | "private" | "public" | "support" | "close" | "together" | "apart" | "back" | "busy" | "pause" | "rub";
