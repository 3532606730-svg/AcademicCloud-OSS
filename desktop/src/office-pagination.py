"""Refresh the temporary Writer document before recording PDF link rectangles.

Run only with LibreOffice's bundled, isolated Python. The parent owns the
conversion directory, cancellation and deadline for this process tree.
"""
from pathlib import Path
import json
import re
import subprocess
import sys
import time
import uuid

office = Path(sys.argv[1])
sys.path.insert(0, str(office.parent))
import uno
from com.sun.star.beans import PropertyValue


def properties(**values):
    return tuple(PropertyValue(key, 0, value, 0) for key, value in values.items())


def restore_note_bookmarks(document):
    # Writer may rename bookmarks while moving imported content into a note.
    # Links still use the original, language-independent name from our DOCX.
    bookmarks = document.Bookmarks
    for name in bookmarks.ElementNames:
        target, space, _ = name.partition(" ")
        if space and re.fullmatch(r"(?:Fn|En)[1-9][0-9]*_[1-9][0-9]*", target) and not bookmarks.hasByName(target):
            bookmarks.getByName(name).Name = target


def disable_contents_links(index):
    # Writer adds links by default even when Word's TOC omits the h switch.
    # Preserve the remaining entry tokens, including page numbers and tabs.
    formats = index.LevelFormat
    for level in range(1, min(index.Level, 3) + 1):
        tokens = tuple(token for token in formats.getByIndex(level) if not any(
            prop.Name == "TokenType" and prop.Value in ("TokenHyperlinkStart", "TokenHyperlinkEnd")
            for prop in token))
        uno.invoke(formats, "replaceByIndex", (level, uno.Any("[][]com.sun.star.beans.PropertyValue", tokens)))


def refresh_contents(indexes):
    # Writer imports Word's cached TOC. document.refresh() alone never
    # regenerates those entries, even for fields marked dirty.
    for index in indexes:
        index.update()
    return tuple(index.Anchor.String for index in indexes)


def preserve_column_whitespace(document, root):
    # Writer stretches unequal columns to fill the text area. Reserve Word's
    # unused width on the section itself, leaving page headers and footers alone.
    path = root / "columns.json"
    if not path.exists():
        return
    layouts = json.loads(path.read_text(encoding="utf-8"))
    sections = [s for s in document.TextSections
                if s.TextColumns.ColumnCount > 1 and not s.TextColumns.IsAutomatic]
    # Some Writer versions merge adjacent sections. Never guess which one to edit.
    if len(sections) != len(layouts):
        return
    for section, layout in zip(sections, layouts):
        columns = section.TextColumns.Columns
        gaps = layout["gaps"]
        if len(columns) != len(gaps) + 1 or section.SectionRightMargin != 0:
            return
        for left, right, gap in zip(columns, columns[1:], gaps):
            if abs(left.RightMargin + right.LeftMargin - gap * 2540 / 1440) > 3:
                return
    for section, layout in zip(sections, layouts):
        if layout["remainder"]:
            section.SectionRightMargin = round(layout["remainder"] * 2540 / 1440)


def print_document(desktop, root):
    document = desktop.loadComponentFromURL(
        (root / "manuscript.docx").as_uri(), "_blank", 0,
        properties(Hidden=True, ReadOnly=True, MacroExecutionMode=0, UpdateDocMode=0))
    if not document:
        raise RuntimeError("office_document_unavailable")
    try:
        preserve_column_whitespace(document, root)
        restore_note_bookmarks(document)
        # A footnote in a split table can move later rows and notes after the
        # first layout pass. Force layout through the last page before export.
        controller = document.CurrentController
        indexes = [index for index in document.DocumentIndexes
                   if index.ServiceName == "com.sun.star.text.ContentIndex"]
        links = sys.argv[2]
        if len(indexes) != len(links):
            raise RuntimeError("office_contents_mismatch")
        for index, enabled in zip(indexes, links):
            if enabled == "0":
                disable_contents_links(index)
        previous = None
        for _ in range(5):
            controller.ViewCursor.jumpToLastPage()
            document.refresh()
            # A longer TOC can push individual headings across a page break
            # without changing the total number of pages.
            contents = refresh_contents(indexes)
            pages = controller.PageCount
            if (pages, contents) == previous and pages > 0:
                break
            previous = (pages, contents)
        else:
            raise RuntimeError("office_pagination_unstable")
        # Writer can still move footnote frames on entering print layout without
        # changing the page count. A page-range export skips later frames, so
        # lay out all pages in this private directory before recording links.
        if pages > 1:
            preview = root / "layout.pdf"
            document.storeToURL(preview.as_uri(), properties(
                FilterName="writer_pdf_Export", Overwrite=False))
            preview.unlink()
            document.refresh()
            refresh_contents(indexes)
        document.storeToURL((root / "manuscript.pdf").as_uri(),
                            properties(FilterName="writer_pdf_Export", Overwrite=False))
        if controller.PageCount != pages:
            raise RuntimeError("office_pagination_changed")
    finally:
        document.close(True)


def main():
    root = Path.cwd()
    pipe = "pipe,name=academiccloud" + uuid.uuid4().hex + ";urp;"
    context = uno.getComponentContext()
    resolver = context.ServiceManager.createInstanceWithContext(
        "com.sun.star.bridge.UnoUrlResolver", context)
    process = subprocess.Popen([
        str(office), "-env:UserInstallation=" + (root / "profile").as_uri(),
        "--headless", "--nologo", "--norestore",
        "--accept=" + pipe + "StarOffice.ServiceManager",
    ], creationflags=subprocess.CREATE_NO_WINDOW)
    try:
        while process.poll() is None:
            try:
                remote = resolver.resolve("uno:" + pipe + "StarOffice.ComponentContext")
                break
            except uno.getClass("com.sun.star.connection.NoConnectException"):
                time.sleep(0.2)
        else:
            raise RuntimeError("office_unavailable")
        desktop = remote.ServiceManager.createInstanceWithContext(
            "com.sun.star.frame.Desktop", remote)
        try:
            print_document(desktop, root)
        finally:
            desktop.terminate()
    finally:
        # Keep the launcher under the host's timeout and cancellation even
        # during startup failure. Never attach to the user's running office.
        process.wait()


if __name__ == "__main__":
    main()
