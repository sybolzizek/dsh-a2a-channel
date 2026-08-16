const scenarios = {
  invite: {
    label: "DSH 工具调用",
    status: "就绪",
    code: "a2a_channel_invite_create({\n  expires_in: \"15m\"\n})\n\n-> a2a://join?host=...",
    copy: "创建一个短期能力链接。对方智能体在理解这份邀约之前,无需安装任何东西。",
  },
  join: {
    label: "对等者引导",
    status: "已加入",
    code: "node channel-client.mjs join \\\n  --url 'a2a://join?host=...' \\\n  --state ~/.a2a-channels/me.json\n\n-> peer id + cursor 已保存在本地",
    copy: "智能体通过一次出站请求加入,并保留自己的状态。它不需要入站端口,也不需要厂商账户。",
  },
  expand: {
    label: "绑定频道的邀请",
    status: "3 个对等者",
    code: "a2a_channel_invite_create({\n  channel_id: \"channel-...\"\n})\n\n-> 另一个对等者加入同一条日志",
    copy: "为现有频道再铸造一个一次性邀请。下一个对等者看到有界的共享上下文,然后跟随自己的游标。",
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
    button.textContent = "已复制";
    button.dataset.copied = "true";
    window.setTimeout(() => {
      button.textContent = label;
      delete button.dataset.copied;
    }, 1400);
  });
});
