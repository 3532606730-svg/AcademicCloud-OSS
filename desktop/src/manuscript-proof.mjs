import { extname } from "node:path";
import { isExportableDocxManuscript, prepareManuscriptPrintJob, renderManuscriptPdf, writeRenderedPdf } from "./print-pdf.mjs";

// One transient proof for one window and authenticated account. The file chooser never accepts bytes from a renderer.
export class DesktopManuscriptProof {
  #proof = null;
  #draining = Promise.resolve();

  constructor({ access, trusted, exclusive, choose, render = renderManuscriptPdf }) {
    Object.assign(this, { access, trusted, exclusive, choose, render });
  }

  clear() {
    this.#proof?.controller.abort();
    this.#proof = null;
  }

  release(event, id) {
    if (this.#proof && this.trusted(event) && this.#proof.id === id && this.#proof.frame === event.senderFrame) this.clear();
  }

  async #current(proof, event) {
    return !!proof?.binding && proof.frame === event.senderFrame && this.trusted(event)
      && await this.access.isCurrentBinding(proof.binding) && this.trusted(event) && this.#proof === proof;
  }

  async preview(event, id, input) {
    if (!this.trusted(event) || typeof id !== "string" || !/^[a-f0-9-]{36}$/u.test(id)
      || !isExportableDocxManuscript(input) || input.html !== undefined) return { status: "failed" };
    this.clear();
    const proof = { id, frame: event.senderFrame, controller: new AbortController(), binding: null, rendered: null };
    this.#proof = proof;
    const action = this.#draining.then(() => {
      if (this.#proof !== proof) return { status: "cancelled" };
      return this.exclusive(async () => {
        try {
          proof.binding = (await this.access.sessionKey())?.key;
          if (!await this.#current(proof, event)) return { status: "cancelled" };
          const rendered = await this.render(prepareManuscriptPrintJob(input), undefined, proof.controller.signal);
          if (rendered.pdfBuffer.length > 32 * 1024 * 1024) return { status: "too_large" };
          if (!await this.#current(proof, event)) return { status: "cancelled" };
          proof.rendered = rendered;
          return { status: "ready", bytes: rendered.pdfBuffer, receipt: rendered.receipt };
        } catch (error) {
          return { status: proof.controller.signal.aborted || error?.code === "cancelled" ? "cancelled" : "failed" };
        }
      });
    });
    this.#draining = action.then(() => undefined, () => undefined);
    return action;
  }

  async save(event, id) {
    const proof = this.#proof;
    if (!this.trusted(event) || !proof?.rendered || proof.id !== id) return { status: "failed" };
    return this.exclusive(async () => {
      try {
        if (!await this.#current(proof, event)) return { status: "cancelled" };
        const path = await this.choose(proof.rendered.receipt.outputFileName);
        if (!path || !await this.#current(proof, event)) return { status: "cancelled" };
        if (extname(path).toLowerCase() !== ".pdf") return { status: "failed" };
        return { status: "saved", receipt: await writeRenderedPdf(path, proof.rendered) };
      } catch (error) { return { status: error?.code === "EEXIST" ? "exists" : "failed" }; }
    });
  }
}
