const find = selector => document.querySelector(selector);
const address = find("#origin"), titleInput = find("#name"), output = find("output");
function populate(row) {
  address.value = row?.origin ?? "";
  titleInput.value = row?.name ?? "";
  output.textContent = "";
}
async function run(action) {
  const fields = find("fieldset");
  if (fields.disabled) return;
  fields.disabled = true;
  output.textContent = "";
  try { await action(); }
  catch { output.textContent = "请检查服务器地址及配置文件后重试。"; }
  finally { fields.disabled = false; }
}
window.servers.list().then(rows => {
  const select = find("select");
  select.add(new Option("添加新数据库",""));
  for (const row of rows) select.add(new Option(row.name + " · " + row.origin,row.origin));
  select.onchange = () => populate(rows.find(row => row.origin === select.value));
  find("#saved").hidden = !rows.length;
});
find("#import").onclick = () => run(async () => {
  const row = await window.servers.importFile();
  if (row) populate(row);
});
find("#test").onclick = () => run(async () => {
  output.textContent = "正在检查连接…";
  output.textContent = await window.servers.test(address.value) ? "服务器已就绪。" : "连接失败，请检查地址、网络或服务状态后重试。";
});
find("form").onsubmit = event => {
  event.preventDefault();
  void run(async () => {
    const result = await window.servers.choose({origin:address.value, name:titleInput.value});
    if (!result) output.textContent = "未切换。请先完成导出或关闭设置，再重试。";
  });
};
