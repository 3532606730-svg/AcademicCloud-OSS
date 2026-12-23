# AcademicCloud

[中文](README.md) · 0.5.3 beta · Source code under AGPL-3.0-only

**Let AI search the library you’ve built over the years. Follow a citation back to the page.**

![The assistant lists three editions of Euclid’s Elements in Chinese with PDF page numbers and the wording of each](docs/screenshots/assistant.png)

*Windows 0.5.3 beta, Chinese interface. The demo library holds 24 public documents and the question named no file. DeepSeek Flash found three editions of the Chinese Elements and quoted the same sentence from each. The Waseda manuscript uses a different verb from the other two. The text of these three pages had been recognized and corrected beforehand.*

I built AcademicCloud because choosing papers to upload to an AI assistant assumes I can remember which ones matter. Sometimes the paper that would change my argument is the one I’ve forgotten I read.

AcademicCloud is a research workstation for individuals and teams. Start with a question. The assistant searches the collections you select and have permission to use. When it cites a page, you can open the source, check the context and save the passage with your notes. Carry the reference into a draft for a colleague to review.

![The library shows six recently opened reading guides above a catalog of titles, authors and historical periods](docs/screenshots/library.png)

*The library in Windows 0.5.2, with 26 original bibliographic guides. Each progress bar refers to a two-page guide.*

```mermaid
flowchart TD
  Q["Research question"] --> A["Main assistant"]
  A --> S["Search authorized collections"]
  A -. Online search enabled .-> E["External records"]
  E -. Obtain rights and add to library .-> S
  S --> P["Read relevant pages"]
  P --> R["Check the source"]
  R --> C["Evidence cards and footnotes"]
  C --> T["Colleague review"]
```

## Start with the detail you remember

> Which studies tested students only at the end of the course? Which tested them again six months later? Search the papers in this project and cite the methods pages. List records without accessible full text separately.

Try widening the scope of this example to all the collections you can access on the current server. That gives the assistant a chance to find a paper you left out of the project. It searches the index and reads relevant pages on demand. Coverage depends on the material connected to that server, your permissions, document versions and indexing status.

| Research question | What to do in AcademicCloud |
| --- | --- |
| Did anyone follow up on this study? | Enable online search. The main assistant can look up titles, authors, DOIs and links through sources such as Crossref. Full text depends on the record, the interface and your rights. |
| Did scores fail to improve at six months, or did nobody measure them? | Ask Deep Research to investigate measurement dates and results separately. Its read-only branches use authorized library material. Follow page citations to compare the methods and results sections. |
| Did OCR get that number right? | Check the transcription against the scan and keep corrections tied to the page and edition. For multilingual work, compare the source, corrected text and translation. |
| Will a colleague understand this footnote months from now? | Save the source and your reasoning on an evidence card. Reuse the reference in notes and drafts. Share a passage for comments or co-editing. Opening the underlying document requires separate permission. |

## Write up a finding and invite review

**The assistant proposes a footnote. You decide.** Two quotations in this draft had no notes. The assistant found the pages and proposed one footnote for each, showing the passage, the text of the note and the PDF page. The draft stays as it is until you confirm.

![The draft on the left. On the right, a proposed footnote with its passage, source and confirmation button](docs/screenshots/footnote-proposal.png)

*Windows 0.5.3 beta, DeepSeek Flash.*

**From a footnote back to the scan in 14 seconds**

![An evidence card becomes a footnote. Following the note opens the scanned source page.](docs/media/writing.gif)

*One [public-domain page](https://commons.wikimedia.org/w/index.php?oldid=1318837096) from chapter 3 of the Shiji. A human wrote the text. A script operated the Chinese 0.5.2 client. The recording is sped up and skips the intervening export.*

A shipment of tea leaves Hankou, arrives in Shanghai and sails on to London. Three entries appear in port records. How many exports should a historian count? These two sample drafts show the Chinese interface in the Windows 0.5.2 private beta.

**Explain assumptions in a footnote.** In the first draft, the author uses a hypothetical route to explain how ports count shipments. The first footnote makes that assumption explicit. The second recommends keeping the original units so another reader can check the conversions.

![The editor shows the sample article, two note markers and both footnotes on the same page](docs/screenshots/writing.png)

**Discuss a specific sentence.** In a separate shared draft, a colleague suggests explaining why adding up every port’s trade figures can overstate national trade. The author can compare the wording, reply, accept the change or reject it. The reviewer uses a demo account.

![The shared draft highlights deleted and proposed text beside a pending suggestion and review controls](docs/screenshots/review.png)

## Quick start

This repository publishes the source code only, without a Windows installer. The research and writing features live in the desktop client, so [build it for Windows](docs/windows-build.md) and connect it to a site you host or already have access to. To look at the Drive alone, run the local trial.

~~~sh
git clone https://github.com/3532606730-svg/AcademicCloud-OSS.git
~~~

**Choose the path that fits your setup.** The [deployment and client guide](docs/agent-setup.md) includes commands, expected results and recovery steps for people and coding agents. Give an agent the target and approved scope. Enter passwords, storage credentials and model keys yourself through protected input or configuration files.

| Goal | Start here | Check the result |
| --- | --- | --- |
| Join an existing site | Enter its HTTPS origin in the generic Windows client, or import JSON containing origin and an optional name. Test the connection. | Sign in, search a public PDF for a phrase and open the original page. |
| Try Drive locally | Use a fresh database, Node.js 24.16.0 and npm 11.19.1 for the [local trial](deployment/README.md). | Sign in at http://127.0.0.1:5173. Use synthetic files only. The memory store loses file contents on restart. |
| Host a team site | Prepare Linux, systemd, Nginx, HTTPS, SQLite and a private Alibaba Cloud OSS bucket. Follow the [deployment steps](deployment/README.md) to initialize the database and first Owner. | Check that /api/ready reports ready. Upload and download a synthetic file, compare the bytes and connect the desktop client. |
| Package Windows | Follow the [Windows build guide](docs/windows-build.md) with the LibreOffice 26.2.4.2 x64 administrative image. Publishers can preconfigure a site. | Check the research and update origins separately. Adding a research site grants no software update privileges. |

Manual reading and writing require no paid model. For questions, choose a local service or authorize a cloud model under [AI and OCR settings](docs/models.md). Start with one public page, disable external search and check each citation. Before inviting collaborators, review [roles](docs/roles.md) and [backup and recovery](docs/recovery.md).

## Architecture and data access

| Component | Responsibilities and data flow |
| --- | --- |
| Windows client and local Core | The interface and assistant share research tools. Read cached material and search local indexes offline. A working local model also supports some offline questions. |
| Site Core | Manages accounts, collection permissions and synchronization. The database stores records and object storage holds original files. Each server has its own sign-in and search scope. |
| External sources | Online searches send queries to the selected providers. Federated search is unavailable when the scope is strictly limited to the current page or selection. |
| Models and OCR | Cloud models receive authorized task content. Online text recognition receives one page image at a time, and each service asks before its first use. With a local model, site synchronization and external searches can still use the network. |

**How the tools are counted** — In the 0.5.3 beta, the `research-tools-v66` registry contains **102 distinct tools** by name. Of these, 69 read data, 30 propose changes and 3 write data. The assistant discovers tools according to scope and settings. Core checks permissions again at execution. You review proposals for actions that require approval. A given task uses a subset of the registry.

The catalog has **131 source configurations** by unique key. It lists 109 as free, 3 with optional keys and 19 requiring institutional access or a key. A single platform can have several entries. Local bibliographic snapshots are omitted by default. Source configurations do not guarantee availability. Finding a record, opening a link and reading full text are separate capabilities.

**Permissions** — The Owner administers the site. Editing a collection’s public records also requires rights to manage that collection. Members can keep corrections private and choose which work to share within their permissions. Revoking access cannot recall copies someone has already exported.

**Hardware and costs** — Start with an existing Windows PC for reading, annotating and drafting without buying model credits. Local inference needs memory and disk space for the model and cache. GPU acceleration depends on the model and runtime. Budget separately for cloud inference, OCR, database subscriptions, hosting, storage and traffic. A model spending limit applies only to charges covered by that configuration.

## Beta observations and limits

These were separate Windows 0.5.2 tests with different materials and tasks. See the [change notes](docs/changes-0.5.3.md) for what 0.5.3 does differently.

- **Parallel reading.** In a local Qwen3.5-4B test, two branches made overlapping requests and each returned a report with page references for its paper. A group in 0.5.2 had up to three branches. Since 0.5.3 one question can be split into eight, with three running at a time on a local model. Concurrency depends on the model and interface. One pause-and-restart test produced no branch reports. Both came back on a repeat run.
- **Offline follow-up.** In a separate test, two public papers were cached. After a restart offline, the researcher asked a follow-up question and opened page two from a citation.
- **Manuscript export.** An edited English manuscript contained 55,458 words. After DOCX export and reopening in Word, all 735 footnotes and 1 endnote matched in text, order and placement in the body. Paper size and layout software can affect pagination.

Search may miss scans without text, and OCR can misread a passage. A page reference gives you a way to judge whether the source supports a claim.

## Contributing

See the [contributor guide](CONTRIBUTING.md) for a code map, test coverage, pre-submission checks and the roadmap.

The project’s own code is licensed under **AGPL-3.0-only**. Third-party components, models and documents have their own licenses. An installer would include LibreOffice and other third-party programs. Their redistribution terms are still being checked, so no installer is published here yet.

I want research groups to decide where their materials live and researchers across disciplines to help shape the tools. A useful example includes one question, a source you can share publicly and the page you expected to find. Developers can also contribute interface documentation, licensing details and reproducible failure cases. Please keep private notes, unpublished drafts and credentials out of reports.


## Build and licensing

The bundled directory contains a single synthetic entry. [Local catalogs](backend/src/research-sources/data/README.md) require separate installation. From the root with Node.js 24 and npm 11.19.1, run npm ci --strict-allow-scripts, npm run build and npm test. The included tests cover deployment contracts and optional catalogs only.

[Windows](docs/windows-build.md) · [Deployment](deployment/README.md) · [Data](backend/src/research-sources/data/README.md) · [AGPL-3.0-only](LICENSE) · [Third-party notices](legal/THIRD-PARTY-NOTICES.md) · [Source supplements](docs/source-supplements.md)

The root npm test command first checks that all ten catalog files are empty for redistribution. Run individual functional tests separately on a copy with local data installed.
