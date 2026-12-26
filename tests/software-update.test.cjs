const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const path = require("node:path");
const read = file => fs.readFileSync(path.join(__dirname, "..", "plugin/js", file), "utf8");
const app = read("app.js");
const ui = app.slice(app.indexOf("  let updateBusy ="), app.indexOf("  async function startupAutoCheckUpdate"));
const stable = {
  version: "2.0.0", channel: "stable", changelog: "修复表格导出",
  pluginUrl: "https://example.org/plugin.zip", pluginSize: 101, pluginSha256: "a".repeat(64),
  canary: { version: "3.0.0-beta.1", pluginUrl: "https://example.org/beta.zip", rollout: 100 }
};
function setup({manifest = stable, confirm = true, download = {}} = {}) {
  const requests = [], prompts = [], messages = [];
  const button = {};
  const window = {confirm: text => { prompts.push(text); return confirm; }};
  const context = vm.createContext({
    window, global: window, URL, document: { getElementById: () => null },
    els: { updateCheckNowBtn: button }, showMessage: text => messages.push(text),
    fetch: async (url, opts) => {
      const action = url.split("/").pop().split("?")[0];
      requests.push(action);
      const body = opts.body && JSON.parse(opts.body);
      if (action === "download") assert.equal(body.url, stable.pluginUrl);
      if (action === "apply") assert.equal(body.sha256, stable.pluginSha256);
      return { ok: true, json: async () => ({
        "package.json": {version:"1.0.0"}, manifest: {ok:true, manifest},
        download: {ok:true, zipPath:"plugin-1.zip", size:101, sha256:stable.pluginSha256, ...download},
        apply: {ok:true}
      })[action] };
    }
  });
  vm.runInContext(read("updater.js"), context);
  vm.runInContext(ui, context);
  return {check: context.manuallyCheckForUpdate, requests, prompts, messages, button};
}
test("确认一次，忽略灰度，下载后自动安装，阻止重复操作", async () => {
  const t = setup();
  await Promise.all([t.check(), t.check()]);
  await t.check();
  assert.deepEqual(t.requests, ["package.json","manifest","download","apply"]);
  assert.equal(t.prompts.length, 1);
  assert.match(t.prompts[0], /1\.0\.0.*2\.0\.0[\s\S]*修复表格导出/);
  assert.equal(t.button.disabled, true);
});
test("稍后不下载", async () => {
  const t = setup({confirm:false});
  await t.check();
  assert.equal(t.prompts.length, 1);
  assert.deepEqual(t.requests, ["package.json","manifest"]);
  assert.equal(t.button.disabled, false);
});
for (const version of ["1.0.0","0.9.0","2.0.0-beta.1"]) {
  test("不提示 " + version, async () => {
    const t = setup({manifest:{...stable,version}});
    await t.check();
    assert.equal(t.prompts.length, 0);
    assert.equal(t.requests.length, 2);
  });
}
for (const download of [{size:100},{sha256:"b".repeat(64)}]) {
  test("拦截错误 " + Object.keys(download)[0], async () => {
    const t = setup({download});
    await t.check();
    assert.deepEqual(t.requests, ["package.json","manifest","download"]);
    assert.match(t.messages[0], /校验失败/);
    assert.equal(t.button.disabled, false);
  });
}
test("无摘要的旧清单无法触发下载", async () => {
  const t = setup({manifest:{...stable,pluginSha256:undefined}});
  await t.check();
  assert.equal(t.requests.length, 2);
  assert.match(t.messages[0], /SHA-256/);
});
