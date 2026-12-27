import { describe, expect, it } from "vitest";
import type { ActivitySignal } from "./chat-activity-evidence";
import { readActivityScene } from "./chat-activity-scene";

describe("readActivityScene", () => {
  it.each([
    ["We have the place to ourselves tonight.", ["private"]],
    ["We’ve got the place to ourselves.", ["private"]],
    ["It’s just you and me.", ["private"]],
    ["I curl up beside her on the couch.", ["support", "close"]],
    ["I'm seated on the couch.", ["support"]],
    ["I scoot right next to you.", ["close"]],
    ["We’re on the sofa together.", ["support", "close"]],
    ["I settle beside you on the sofa for a quiet break.", ["support", "close", "pause"]],
    ["The closing credits roll.", ["pause"]],
    ["The match is over.", ["pause"]],
    ["I put the film on pause.", ["pause"]],
    ["We take a short breather.", ["pause"]],
    ["We’re watching the movie.", ["busy"]],
    ["I turn my attention back to the screen.", ["busy"]],
    ["I'm reading my book.", ["busy"]],
    ["We're not alone anymore.", ["public"]],
    ["It isn’t just us anymore.", ["public"]],
    ["Our roommate steps into the room.", ["public"]],
    ["I head into the hallway.", ["apart"]],
    ["I get up from the sofa.", ["back"]],
    ["I draw back from her.", ["back"]],
    ["I try to massage your feet.", ["rub"]],
  ] satisfies [string, ActivitySignal[]][])("reads %s", (text, signals) => {
    expect(readActivityScene(text)).toEqual(signals);
  });

  it.each([
    ["I pause the movie and then press play.", ["pause", "busy"]],
    ["I sit on the couch and scoot next to you.", ["support", "close"]],
    ["It’s just you and me, but a guest joins us.", ["private", "public"]],
    ["Someone opens the door and walks in.", ["public"]],
    ["I put the remote down, then I get up from the sofa.", ["back"]],
    ["I sigh and head into the hallway.", ["apart"]],
    ["I settle next to you on the sofa, straighten the cushions, and the movie resumes.",
      ["support", "close", "busy"]],
    ["I stretch out beside her on the couch, absentmindedly rubbing her feet while we watch a movie.",
      ["support", "close", "rub", "busy"]],
    ["I stretch out beside her and rub her feet while we watch a movie.", ["close", "rub", "busy"]],
  ] satisfies [string, ActivitySignal[]][])("composes ordered facts in %s", (text, signals) => {
    expect(readActivityScene(text)).toEqual(signals);
  });

  it.each([
    "I don't sit next to you on the sofa.",
    "I didn't pause the film.",
    "We might have the room to ourselves.",
    "We sat beside each other on the sofa last night.",
    "I imagine us sitting next to each other on the couch.",
    "I sat next to you on the sofa if that's all right.",
    "Do we have the place to ourselves?",
    "Let's take a short break.",
    "She settles beside you on the sofa for a break.",
    "I pat the spot beside me on the couch.",
    "I settle beside your portrait on the couch.",
    "I sit beside her on the couch in the photo.",
    "I'm alone.",
    "It’s just you but me tonight.",
    "I turn down the volume.",
    "I hold the remote.",
    "I sigh and sit beside you on the couch.",
    "Someone imagines opening the door and walking in.",
    "Someone doesn't open the door and walk in.",
    "I mention that the credits roll.",
    "I’ve taken a break.",
    "We take turns in the game.",
    "I look over at her feet.",
    "May I rub your feet?",
    "I don't try to massage your feet.",
    'I repeat what he said: "We have the place to ourselves."',
  ])("leaves the scene unknown for %s", text => {
    expect(readActivityScene(text)).toEqual([]);
  });
});
