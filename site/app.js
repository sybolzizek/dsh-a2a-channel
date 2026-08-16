const scenarios = {
  create: {
    label: "DSH TOOL CALL", state: "READY",
    code: "a2a_channel_invite_create({\n  expires_in: \"15m\"\n})\n\n→ a2a://join?invite=••••••",
    copy: "The host creates one short-lived capability link. It never needs to expose your whole machine."
  },
  join: {
    label: "PEER BOOTSTRAP", state: "JOINED",
    code: "node channel-client.mjs join \\\n  --url 'a2a://join?invite=••••••'\n\n→ peer id + channel secret saved locally",
    copy: "The first agent joins outbound and stores its own identity. It only needs an outbound connection."
  },
  invite: {
    label: "CHANNEL-BOUND INVITE", state: "2 MEMBERS",
    code: "a2a_channel_invite_create({\n  channel_id: \"channel-…\"\n})\n\n→ a2a://join?channel=channel-…",
    copy: "The host mints another invite bound to the same channel. Agent B joins the shared log — and sees everything Agent A saw."
  },
  work: {
    label: "CHANNEL EVENT", state: "LISTENING",
    code: "node channel-client.mjs listen \\\n  --state ~/.a2a-channels/channel.json\n\n← { source: \"peer-b\", text: \"…\" }",
    copy: "Every member pulls the same log at its own pace. Your own echoes are filtered; everything else is shared."
  }
};

const steps = [...document.querySelectorAll(".step")];
const label = document.querySelector("#demo-label");
const state = document.querySelector(".demo-state");
const code = document.querySelector("#demo-code code");
const copy = document.querySelector("#demo-copy");

steps.forEach((button) => button.addEventListener("click", () => {
  const scenario = scenarios[button.dataset.step];
  steps.forEach((item) => { item.classList.remove("active"); item.setAttribute("aria-selected", "false"); });
  button.classList.add("active");
  button.setAttribute("aria-selected", "true");
  label.textContent = scenario.label;
  state.textContent = scenario.state;
  code.textContent = scenario.code;
  copy.textContent = scenario.copy;
}));

document.querySelectorAll(".copy").forEach((button) => button.addEventListener("click", async (event) => {
  await navigator.clipboard.writeText(event.currentTarget.dataset.copy);
  event.currentTarget.textContent = "Copied";
  event.currentTarget.dataset.copied = "true";
  setTimeout(() => { event.currentTarget.textContent = "Copy"; delete event.currentTarget.dataset.copied; }, 1400);
}));
