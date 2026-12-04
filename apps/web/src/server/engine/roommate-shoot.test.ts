import { describe, expect, it } from "vitest";
import {
  canOfferNextSet, canOfferShootDetails, initialRoommateShoot, type RoommateShoot, type RoommateShootEvent,
} from "@/contracts/turns/roommate-shoot";
import { applyRoommateShootEvidence, roommateShootPrompt } from "./roommate-shoot";

function apply(
  state: RoommateShoot,
  kind: RoommateShootEvent["kind"],
  player = "",
  roommate = "",
  detail?: string,
) {
  return applyRoommateShootEvidence(state, [{ kind, player, roommate, detail }], {
    player: player ? `"${player}"` : "",
    assistant: roommate ? `"${roommate}"` : "",
  }, kind);
}

const invited = () => apply(initialRoommateShoot(), "invite", "", "Can you help me take a few photos?");
const shooting = () => apply(invited(), "agree_shoot", "I can take some portraits.", "Thanks, let's start.");
const detailOffered = () => {
  const flirt = apply(shooting(), "mutual_flirt", "Depends. Which side is trouble?", "Wouldn't you like to know?");
  return apply(flirt, "offer_detail", "", "Can you get some detail shots of my feet?");
};

describe("roommate-shoot authored progress", () => {
  it.each(["No, I don't want to do that.", "Sorry, I'm not comfortable with it.", "Um... maybe another time."])(
    "respects different kinds of refusal without converting them to interest: %s",
    (no) => {
      const declined = apply(invited(), "decline", no, "No worries.");
      expect(declined).toMatchObject({ status: "declined", privateTime: false, keeper: "" });
      expect(roommateShootPrompt(declined)).toContain("Don't reopen it");
      expect(apply(declined, "agree_shoot", "I suppose so.", "Great")).toEqual(declined);
    },
  );

  it("works through a setup-only counteroffer or a completed professional shoot", () => {
    const help = apply(invited(), "agree_setup_only", "I can hold the light, but I'll leave the photos to you.", "That's all I need.");
    expect(help).toMatchObject({ status: "setup_only", portraitsOnly: true });
    expect(canOfferShootDetails(help)).toBe(false);
    const done = apply(shooting(), "finish", "Let's keep the second portrait.", "Agreed, keep the second.", "Second portrait");
    expect(done).toMatchObject({ keeper: "Second portrait", status: "finished", privateTime: false });
    expect(apply(done, "finish", "Keep that one instead.", "Okay.", "Replacement")).toEqual(done);
  });

  it("requires distinct agreement to each proposed change, without implying private time", () => {
    expect(canOfferShootDetails(shooting())).toBe(false);
    const offered = detailOffered();
    expect(offered).toMatchObject({ detailShots: "offered", nextSet: "not_offered" });
    const unclear = { player: "I don't know, what do you mean?", assistant: "Never mind; we can keep going." };
    expect(applyRoommateShootEvidence(offered, [], unclear, "unclear")).toEqual(offered);
    expect(apply(offered, "offer_next_set", "", "Are you okay with the next set?")).toEqual(offered);
    const agreed = apply(offered, "agree_detail", "Sure, we can do those detail photos.");
    expect(canOfferNextSet(agreed)).toBe(true);
    const asked = apply(agreed, "offer_next_set", "", "Are you okay with this next set?");
    const next = apply(asked, "agree_next_set", "I'm comfortable photographing that set.");
    expect(next).toMatchObject({ detailShots: "agreed", nextSet: "agreed", privateTime: false });
    expect(apply(next, "private_time", "Looks good.", "She puts the camera down.")).toEqual(next);
  });

  it("keeps earlier consent and setup when the next set alone is declined", () => {
    const agreed = apply(detailOffered(), "agree_detail", "Sure, we can do those detail photos.");
    const setup = apply(agreed, "set_up", "Let's shoot those by the light.", "She gets into position by the light.", "Window detail set");
    const asked = apply(setup, "offer_next_set", "", "Are you okay with the next set?");
    const no = apply(asked, "decline_next_set", "Not that one. The previous setup is fine.");
    expect(no).toMatchObject({ detailShots: "agreed", nextSet: "declined", portraitsOnly: false, setup: setup.setup });
    expect(canOfferNextSet(no)).toBe(false);
    expect(apply(no, "agree_next_set", "Looks good.")).toEqual(no);
  });

  it("prioritizes explicit narrowing and ignores a repeated or privately thought agreement", () => {
    const offered = detailOffered();
    const response = "I like the look, but no, let's stick with portraits.";
    const boundary = applyRoommateShootEvidence(offered, [
      { kind: "agree_detail", player: "I like the look", roommate: "" },
      { kind: "portrait_boundary", player: "let's stick with portraits", roommate: "" },
    ], { player: `"${response}"`, assistant: "She nods." }, "refuse");
    expect(boundary).toMatchObject({ status: "shooting", portraitsOnly: true, detailShots: "not_offered" });
    expect(canOfferNextSet(boundary)).toBe(false);
    expect(canOfferShootDetails(boundary)).toBe(false);
    expect(apply(boundary, "agree_detail", "Sure.")).toEqual(boundary);
    expect(applyRoommateShootEvidence(offered, [
      { kind: "agree_detail", player: "Sure, let's do it.", roommate: "" },
    ], { player: "*Sure, let's do it.*", assistant: "She waits." }, "private-thought")).toEqual(offered);
    expect(applyRoommateShootEvidence(offered, [
      { kind: "agree_detail", player: "Sure.", roommate: "" },
    ], { player: "What?", assistant: "She waits." }, "invented")).toEqual(offered);
  });

  it("separates mutual private time from work and preserves earlier work when leaving", () => {
    const working = apply(shooting(), "set_up", "Let's point the reflector there.", "She shifts the reflector.", "White reflector near window");
    const paused = apply(working, "pause", "I'm late for work; I get up and leave.");
    expect(paused).toMatchObject({ status: "paused", setup: working.setup, keeper: "", privateTime: false });

    const invitedToStay = apply(working, "player_personal_offer", "Could we put the camera away and spend time together?");
    const refused = apply(invitedToStay, "decline_personal", "", "No, let's keep it professional.");
    expect(refused).toMatchObject({ status: "shooting", personalOffer: "none", privateTime: false });
    const mutual = apply(invitedToStay, "private_time", "Yes, let's turn it off and sit together.", "I'd like that. She turns the camera off.");
    expect(mutual).toMatchObject({ status: "paused", setup: working.setup, keeper: "", privateTime: true });

    const finished = apply(working, "finish", "That window portrait is the one.", "Agreed, keep it.", "Window portrait");
    const offer = apply(finished, "roommate_personal_offer", "", "Would you spend a little time with me after this?");
    const shared = apply(offer, "private_time", "Yes, I'd like that.", "She smiles and puts the camera away.");
    expect(shared).toMatchObject({ status: "finished", keeper: "Window portrait", privateTime: true });
    expect(apply(shared, "private_time", "Yes.", "She turns it off.")).toEqual(shared);
  });
});
