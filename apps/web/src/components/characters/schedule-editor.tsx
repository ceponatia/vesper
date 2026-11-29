"use client";

import { scheduleKinds, type ScheduleEntry, type ScheduleKind } from "@/contracts";
import { Button } from "@/components/ui/button";
import { cx } from "@/components/ui/cx";
import { Field } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { UNSPECIFIED_SCHEDULE_MINUTE } from "./character-author-draft";

export interface ScheduleEditorProps {
  schedule: readonly ScheduleEntry[];
  onChange: (schedule: ScheduleEntry[]) => void;
  outfitPresets?: readonly { id: string; name: string }[];
}

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;
const kindLabel = (kind: ScheduleKind): string => kind.charAt(0).toUpperCase() + kind.slice(1);

function timeValue(minute: number): string {
  if (minute === UNSPECIFIED_SCHEDULE_MINUTE) return "";
  return `${String(Math.floor(minute / 60)).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")}`;
}

function minuteValue(value: string): number {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(value);
  return match ? Number(match[1]) * 60 + Number(match[2]) : UNSPECIFIED_SCHEDULE_MINUTE;
}

export function ScheduleEditor({ schedule, onChange, outfitPresets = [] }: ScheduleEditorProps) {
  const update = (index: number, patch: Partial<ScheduleEntry>) =>
    onChange(schedule.map((entry, i) => (i === index ? { ...entry, ...patch } : entry)));
  const remove = (index: number) => onChange(schedule.filter((_, i) => i !== index));
  const add = () => onChange([
    ...schedule,
    { startMinute: 9 * 60, endMinute: 17 * 60, activity: "", locationName: "" },
  ]);
  const toggleDay = (index: number, entry: ScheduleEntry, day: number) => {
    const selected = new Set(entry.days);
    if (selected.has(day)) selected.delete(day);
    else selected.add(day);
    const days = selected.size === 0 || selected.size === WEEKDAYS.length
      ? undefined : [...selected].sort((a, b) => a - b);
    update(index, { days });
  };

  return (
    <div className="@container flex flex-col gap-3">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-sm font-medium text-paper-200">Schedule</h3>
        <Button size="sm" onClick={add}>+ Add row</Button>
      </div>
      {schedule.length === 0 ? (
        <p className="rounded-card border border-dashed border-ink-600 px-4 py-6 text-center text-sm text-paper-500">
          No scheduled activities.
        </p>
      ) : (
        <ul className="flex flex-col gap-2">
          {schedule.map((entry, index) => (
            <li key={index} className="flex flex-col gap-3 rounded-card border border-ink-700 bg-ink-850 p-3">
              <fieldset className="min-w-0">
                <legend className="mb-1.5 text-sm font-medium text-paper-300">Days</legend>
                <div className="flex flex-wrap gap-1.5">
                  <Button
                    size="sm"
                    aria-pressed={!entry.days?.length}
                    className={cx(!entry.days?.length && "border-accent-500/40 bg-accent-500/20 text-accent-300")}
                    onClick={() => update(index, { days: undefined })}
                  >
                    Every day
                  </Button>
                  {WEEKDAYS.map((label, day) => {
                    const selected = entry.days?.includes(day) ?? false;
                    return (
                      <Button key={label} size="sm" aria-pressed={selected}
                        className={cx(selected && "border-accent-500/40 bg-accent-500/20 text-accent-300")}
                        onClick={() => toggleDay(index, entry, day)}>
                        {label}
                      </Button>
                    );
                  })}
                </div>
              </fieldset>
              <div className={cx(
                "grid grid-cols-2 gap-2 items-end",
                outfitPresets.length > 0
                  ? "@[48rem]:grid-cols-[8rem_8rem_minmax(0,1fr)_minmax(0,1fr)_7rem_minmax(0,1fr)_auto]"
                  : "@[48rem]:grid-cols-[8rem_8rem_minmax(0,1fr)_minmax(0,1fr)_7rem_auto]",
              )}>
                <Field label="From" className="min-w-0">
                  {(id) => (
                    <Input id={id} type="time" value={timeValue(entry.startMinute)}
                      onChange={(event) => update(index, { startMinute: minuteValue(event.target.value) })} />
                  )}
                </Field>
                <Field label="Until" className="min-w-0">
                  {(id) => (
                    <Input id={id} type="time" value={timeValue(entry.endMinute)}
                      onChange={(event) => update(index, { endMinute: minuteValue(event.target.value) })} />
                  )}
                </Field>
                <Field label="Doing" className="min-w-0">
                  {(id) => <Input id={id} value={entry.activity} placeholder="Waiting tables…"
                    onChange={(event) => update(index, { activity: event.target.value })} />}
                </Field>
                <Field label="Where" className="min-w-0">
                  {(id) => <Input id={id} value={entry.locationName} placeholder="Dockside Café…"
                    onChange={(event) => update(index, { locationName: event.target.value })} />}
                </Field>
                <Field label="Kind" className="min-w-0">
                  {(id) => (
                    <Select id={id} value={entry.kind ?? ""}
                      onChange={(event) => update(index, { kind: scheduleKinds.find((kind) => kind === event.target.value) })}>
                      <option value="">— (none)</option>
                      {scheduleKinds.map((kind) => <option key={kind} value={kind}>{kindLabel(kind)}</option>)}
                    </Select>
                  )}
                </Field>
                {outfitPresets.length > 0 ? (
                  <Field label="Wearing" className="min-w-0">
                    {(id) => (
                      <Select id={id} value={entry.outfitPresetId ?? ""}
                        onChange={(event) => update(index, { outfitPresetId: event.target.value || undefined })}>
                        <option value="">— (keep current)</option>
                        {outfitPresets.map((preset) => <option key={preset.id} value={preset.id}>{preset.name || "Unnamed preset"}</option>)}
                      </Select>
                    )}
                  </Field>
                ) : null}
                <Button onClick={() => remove(index)} aria-label="Remove schedule row" className="justify-self-start">✕</Button>
              </div>
              {entry.startMinute >= 0 && entry.endMinute >= 0 && entry.endMinute < entry.startMinute ? (
                <p className="text-xs text-paper-500">Ends on the next day.</p>
              ) : null}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
