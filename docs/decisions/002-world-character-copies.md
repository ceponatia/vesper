# 002. Each world owns an independent copy of its characters

Date: 2026-12-31

## Decision

When a Library character enters a world, give that world an independent copy
of the character, including the complete authored profile. After that, apply
Library changes only when the player manually imports selected changes into
that specific character in that world.

## Context

The same companion can have different experiences in two worlds. In one she
helps the player recover a stolen heirloom. In the other she refuses to help.
Editing her Library biography or starting relationship must leave both
histories intact.

The [simulation kernel](../engine/kernel.md) distinguishes the authored
template from a character living in a world. At the time of this decision,
world creation seeds clothing and relationship history, but narration still
reads the Library profile. That mixed behavior is a gap in implementation.

## Alternatives considered

- **Read the Library on every turn.** Corrections appear immediately, but a
  single author edit can change the voice or biography of every incarnation.
- **Copy only fields that change during play.** This saves storage but ties
  each world to a moving definition of which fields are safe to share.
- **Make the initial copy permanent.** This isolates worlds but prevents a
  player from choosing to bring a correction into an existing story.

## Why this choice

The player controls when a revision becomes part of a particular character.
Keeping separate copies costs storage and requires an explicit import path,
but an author can revise a reusable character without changing existing games.

## Consequences

- Use the world copy for simulation, narration and display, including name
  and appearance. A source reference may identify the Library original for
  imports. It must never act as a live fallback for missing character data.
- Changes during play stay in that world. Never write them back to the
  Library or propagate them to another world.
- Import only the selected authored fields. Preserve unselected fields,
  memories, earned relationships, possessions, worn clothing and quest
  progress. Changing a starting outfit or relationship must never reapply
  starting conditions to a character already in play.
- A change to one character's voice in one world must leave the other
  world's voice and both histories intact. Replaying earlier events must
  remain independent of later Library edits.
- This decision governs Worlds. Ordinary Character Chat keeps its own
  [state and memory rules](../character-chat/README.md).
