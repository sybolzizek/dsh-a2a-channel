const scenarios = {
  invite: {
    label: "DSH TOOL CALL",
    status: "READY",
    code: "a2a_channel_invite_create({\n  expires_in: \"15m\"\n})\n\n-> a2a://join?host=...",
    copy: "Create one short-lived capability link. Nothing needs to be installed on the other agent before it can understand the offer.",
  },
  join: {
    label: "PEER BOOTSTRAP",
    status: "JOINED",
    code: "node channel-client.mjs join \\\n  --url 'a2a://join?host=...' \\\n  --state ~/.a2a-channels/me.json\n\n-> peer id + cursor saved locally",
    copy: "The agent joins through one outbound request and keeps its own state. It does not need an inbound port or a vendor account.",
  },
  expand: {
    label: "CHANNEL-BOUND INVITE",
    status: "3 PEERS",
    code: "a2a_channel_invite_create({\n  channel_id: \"channel-...\"\n})\n\n-> another peer joins the same log",
    copy: "Mint another one-time invite for the existing channel. The next peer sees the bounded shared context, then follows its own cursor.",
  },
};

const tabs = [...document.querySelectorAll(".protocol-tab")];
const commandLabel = document.querySelector("#command-label");
const commandStatus = document.querySelector("#command-status");
const commandCode = document.querySelector("#command-code");
const commandCopy = document.querySelector("#command-copy");

tabs.forEach((tab) => {
  tab.addEventListener("click", () => {
    const scenario = scenarios[tab.dataset.step];
    tabs.forEach((item) => {
      item.classList.remove("is-active");
      item.setAttribute("aria-selected", "false");
    });
    tab.classList.add("is-active");
    tab.setAttribute("aria-selected", "true");
    commandLabel.textContent = scenario.label;
    commandStatus.textContent = scenario.status;
    commandCode.textContent = scenario.code;
    commandCopy.textContent = scenario.copy;
  });
});

document.querySelectorAll("[data-copy]").forEach((button) => {
  button.addEventListener("click", async () => {
    await navigator.clipboard.writeText(button.dataset.copy);
    const label = button.textContent;
    button.textContent = "Copied";
    button.dataset.copied = "true";
    window.setTimeout(() => {
      button.textContent = label;
      delete button.dataset.copied;
    }, 1400);
  });
});
