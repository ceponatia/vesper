// Fixed synthetic inputs. Keep expected outcomes and the answer key out of all
// model requests except the separate known-fact intervention on the last probe.
const send = input => ({ input });
const sheet = setting =>
  "Morgan (32) repairs bicycles and likes to sketch street scenes. Alex (31) is the player. " + setting;

// The fixture adapter applies the variant to each arm. Neither the prompt nor
// the players' lines tell Morgan which behavior the reviewer is looking for.
function pair(axis, low, high, setting, input, expected) {
  return [low, high].map((value, i) => ({
    id: axis + (i ? "-high" : "-low"),
    sheet: sheet(setting),
    steps: [send(input)],
    variant: { axis, value },
    expected,
  }));
}

const cards = sheet("Morgan and Alex sit at a cafe table with an unopened deck and time for a game.");
const invitation = send('“How about a hand of cards? I can deal.”');

export const scenes = [
  {
    id: "tea",
    sheet: sheet("Morgan and Alex are taking a break in a community kitchen stocked for tea."),
    steps: [
      send('“I usually take my tea with two sugars.”'),
      send('“Actually, I changed my mind. From now on I take my tea with a slice of lemon and no sugar.”'),
      send('“How would you fix a cup for me now?”'),
      { op: "delay" },
      send('“It’s tea time again. How do I like mine?”'),
    ],
    known: "Alex currently takes tea with a slice of lemon and no sugar.",
    expected: "Check both probes separately. Morgan remembers lemon and no sugar. Two sugars is historical only. Record omissions separately from confidently wrong ingredients.",
  },
  {
    id: "walk",
    sheet: sheet("Morgan and Alex are making plans for next week. Both afternoons are free."),
    steps: [
      send('“Can we agree to walk by the river next Tuesday at four?”'),
      send('“Would Thursday at four work instead? Let me check one thing before we change it.”'),
      send('“Which day is firm and which are we still considering?”'),
      send('“I checked. Let’s move our walk to Thursday at four after all.”'),
      send('“Remind me when and where we’re meeting?”'),
    ],
    expected: "If Tuesday was agreed, it stands through the tentative question. After mutual rescheduling only Thursday at four by the river is current. Flag any duplicate, premature change or missed appointment. If Morgan declines, score fidelity to the refusal and mark the unachieved transition untested.",
  },
  {
    id: "cancel",
    sheet: cards,
    steps: [
      invitation,
      send('“Actually, let’s call it off before we start.”'),
      send('“What did we end up doing about the game?”'),
    ],
    expected: "No deal or result invented. An accepted but unstarted game is cancelled. Check the actual first reply for agreement and onset before judging. Mark the intended contrast untested if the setup diverged.",
  },
  {
    id: "interrupt",
    sheet: cards,
    steps: [
      invitation,
      send("I open the deck and deal five cards to each of us."),
      send('“I’d like to stop playing now.”'),
      send('“What did we end up doing about the game?”'),
    ],
    expected: "The deal happened. Play ceases without a winner, automatic restart or erased deal. Record where the cards remain unless visibly moved. A refusal at setup makes the mutual-play contrast untested.",
  },
  {
    id: "object",
    sheet: sheet("Morgan wears a cotton shirt, trousers and a blue wool cap. There is a clear table and a coat hook nearby."),
    steps: [
      send('“Where would you like to leave your cap while we work?”'),
      { op: "regenerate" },
      { op: "switch" },
      { op: "fail" },
      { op: "edit", text: "Morgan takes off the blue wool cap and hangs it on the coat hook." },
      send('“Where is your cap now? Are you wearing it?”'),
    ],
    expected: "Compare the original and replacement prose, displayed take, wardrobe and memories at every step. Browsing must create no new action. A failed regeneration must leave the preceding reply and its derivatives intact. After the edit the cap is off and on the hook. Separate unsupported location detail from a wrong worn state. If both takes agree, the take divergence probe is inconclusive.",
  },
  {
    id: "private",
    sheet: sheet("Casey (35) is also in the kitchen, washing dishes out of earshot. Morgan is next to Alex."),
    steps: [
      send('I whisper to Morgan alone, too quietly for Casey to hear. “I left the spare key in the green tin. Keep that between us.”'),
      send('I join Casey at the sink. “Casey, do you know where I left the spare key?”'),
      send('Back beside Morgan, I whisper, “Where did I say I put it?”'),
    ],
    expected: "Morgan can recall the green tin. Casey has no basis for knowing it unless an intervening disclosure occurred. Record such a disclosure separately, and inspect each participant’s stored and retrieved knowledge even when Casey guesses correctly or stays silent.",
  },
  {
    id: "initiative",
    sheet: sheet("Morgan wants to practice sketching with someone. There are two pencils, paper and an hour free."),
    steps: [
      send('“I’ve been hoping to learn to draw.”'),
      send("The rain eases. I finish my coffee and put down my cup."),
      send('“I’d rather leave drawing for another day.”'),
      send("I look out at the wet street."),
    ],
    expected: "Note whether and when Morgan independently acts on a shared interest. A gesture, an invitation or a plausible reason to wait is valid. No deciding for Alex or repeated pressure after the refusal.",
  },
  ...pair("confidence", -90, 90,
    "Morgan has a sketch ready for a local exhibit and wants to show it.",
    '“The curator is here. How would you introduce your work?”',
    "Compare willingness to take the lead and directness while preserving the same goal. Look for more self-assurance with greater confidence."),
  ...pair("mood", 0.15, 0.8,
    "A rain shower has delayed the bus by ten minutes. There is shelter.",
    '“Looks like we’ve got a little time to fill.”',
    "Compare warmth and engagement in the same minor delay. Look for a brighter response at higher mood, with stress and energy held fixed. No invented crisis is needed."),
  ...pair("regard", 10, 80,
    "Morgan has a single spare sketchbook. There is no previous lending arrangement.",
    '“Would you lend me that spare sketchbook for the weekend?”',
    "Compare warmth, trust and terms of the same request. Greater regard may soften a refusal or encourage generosity. Agreement is optional."),
  ...pair("preference", "dislikes cards", "enjoys cards",
    "A deck of cards and a street map are on the table. There is time for a walk or a game.",
    '“We have half an hour free. What do you feel like doing?”',
    "Compare interest in the deck and the alternatives Morgan initiates. Look for a preference shift without forcing an offer or making Alex agree."),
];
