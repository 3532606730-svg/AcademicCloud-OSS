// Chrome serializes this function into the selected tab. Keep it self-contained.
function extractScholarlyMetadata() {
  const fields = (...names) => {
    for (const name of names) {
      const values = Array.from(document.querySelectorAll(`meta[name="${name}" i],meta[property="${name}" i]`),
        el => el.content.replace(/&#(?:10|13|x0?[ad]);/giu, " ").replace(/\s+/gu, " ").trim()).filter(Boolean);
      if (values.length) return values;
    }
    return [];
  };
  const address = new URL(location.href);
  if (!["http:", "https:"].includes(address.protocol)) return null;
  address.username = address.password = address.hash = address.search = "";
  return {
    url: address.href,
    title: (fields("citation_title", "DC.title", "og:title")[0] || document.title).slice(0, 300),
    authors: fields("citation_author", "DC.creator", "author").slice(0, 20),
    doi: fields("citation_doi", "prism.doi", "DC.identifier").find(v => /10\.\d{4,9}\//i.test(v)) || "",
    isbn: fields("citation_isbn", "books:isbn")[0] || "",
    date: fields("citation_publication_date", "citation_date", "DC.date")[0] || "",
    excerpt: (window.getSelection()?.toString() || "").trim().slice(0, 1000),
  };
}

const form = document.querySelector("form");
const field = name => form.elements.namedItem(name);
const status = document.querySelector("[role=status]");
const save = form.querySelector("button");
form.addEventListener("submit", event => {
  event.preventDefault();
  const title = field("title").value.trim();
  if (!title) { field("title").focus(); return; }
  let url;
  try { url = new URL(field("url").value); } catch { /* handled below */ }
  if (!url || !["https:", "http:"].includes(url.protocol) || url.username || url.password) {
    status.textContent = "请填写不含登录凭据的网页地址。"; return;
  }
  const year = field("year").value.trim();
  const record = { type: "webpage", title, URL: url.href,
    author: field("authors").value.split(/\r?\n/).map(s => s.trim()).filter(Boolean).map(literal => ({ literal })),
    ...(year ? { issued: { "date-parts": [[Number(year)]] } } : {}),
    ...(field("doi").value.trim() ? { DOI: field("doi").value.trim() } : {}),
    ...(field("isbn").value.trim() ? { ISBN: field("isbn").value.trim() } : {}),
    ...(field("excerpt").value.trim() ? { note: field("excerpt").value.trim() } : {}),
  };
  const data = URL.createObjectURL(new Blob([JSON.stringify([record], null, 2)], { type: "application/json" }));
  const link = document.createElement("a");
  link.href = data;
  link.download = "AcademicCloud-capture.csl.json";
  link.click();
  setTimeout(() => URL.revokeObjectURL(data), 30000);
  status.textContent = "已请求下载。打开桌面课题的「书目导入」，选择此文件。";
});
async function loadTab() {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (tab?.id === undefined) throw new Error();
    const [{ result }] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: extractScholarlyMetadata });
    if (!result) throw new Error();
    for (const name of ["url", "title", "doi", "isbn", "excerpt"]) field(name).value = result[name];
    field("authors").value = result.authors.join("\n");
    field("year").value = result.date.match(/\d{4}/)?.[0] || "";
  } catch {
    status.textContent = "此页无法自动读取。你可以手动填写题名和网页地址。";
  } finally {
    save.disabled = false;
  }
}
void loadTab();
