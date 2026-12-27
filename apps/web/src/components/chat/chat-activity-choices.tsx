import { Button } from "@/components/ui/button";
import { Disclosure } from "@/components/ui/disclosure";
import type { ActivityLine, ChatActivityView } from "@/contracts/turns/chat-intimate";

const statusLabels: Record<Exclude<ChatActivityView["status"], "ready">, string> = {
  shared: "Interest shared",
  seated: "Taking a break",
  offered: "Offer made",
  agreed: "Agreed",
  underway: "In progress",
  conditional: "Condition raised",
  declined: "Declined",
  stopped: "Withdrawn",
  completed: "Finished",
  discussion: "Discussion",
  unanswered: "Unanswered",
};

const conditionLabels: Record<NonNullable<ChatActivityView["condition"]>, string> = {
  privacy: "They want some privacy first.",
  position: "They want a more comfortable position first.",
  rest: "They want to rest first.",
};

const choiceLabels: Record<ActivityLine, string> = {
  disclose: "Share my interest",
  pause: "Take a private sofa break",
  ask: "Ask to smell their feet",
  footjob: "Ask about a footjob",
  yes: "Agree to the offer",
  start: "Start without touching",
  finish: "Finish and sit back",
  stop: "Withdraw from the activity",
};

export function ChatActivityChoices({ activity, busy, hasDraft, onChoose }: {
  activity: ChatActivityView;
  busy: boolean;
  hasDraft: boolean;
  onChoose: (choice: ActivityLine) => void;
}) {
  const hint = busy ? "Wait for the conversation to settle."
    : hasDraft ? "Send or clear your draft to add another choice."
      : activity.choices.length > 0 ? "Choose a line to review in your draft." : null;

  return (
    <Disclosure
      title="Activity choices"
      description={activity.status === "ready" ? undefined : (
        <span role="status" className="text-paper-300">
          {statusLabels[activity.status]}
          {activity.condition ? ` · ${conditionLabels[activity.condition]}` : null}
        </span>
      )}
      className="[&>summary]:px-3 [&>summary]:py-1.5 [&>div]:max-h-[min(13rem,32dvh)] [&>div]:gap-2 [&>div]:overflow-y-auto [&>div]:p-3"
    >
      <p className="text-xs leading-relaxed text-paper-500">
        {"A private break on the sofa sets up the scene. Smelling their feet requires confirmed bare feet and agreement to approach without touching."}
        {activity.focus === "footjob" ? " The footjob request is for discussion." : null}
      </p>
      {activity.choices.length > 0 ? (
        <div className="flex flex-wrap gap-2">
          {activity.choices.map((choice) => (
            <Button
              key={choice}
              size="sm"
              disabled={busy || hasDraft}
              onClick={() => onChoose(choice)}
              className="h-auto min-w-0 max-w-full whitespace-normal px-2.5 py-1.5 text-left"
            >
              {choiceLabels[choice]}
            </Button>
          ))}
        </div>
      ) : null}
      {hint ? <p className="text-xs text-paper-500">{hint}</p> : null}
    </Disclosure>
  );
}
