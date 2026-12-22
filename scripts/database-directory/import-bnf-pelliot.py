"""Project the BnF open EAD finding aids. Supply the official XLSX and extracted Pelliot chinois folder."""
import argparse
import hashlib
import json
import re
import xml.etree.ElementTree as ET
import zipfile
from pathlib import Path

NS = {"x": "http://schemas.openxmlformats.org/spreadsheetml/2006/main"}
SOURCE = "https://api.bnf.fr/fr/dumps-de-bnf-archives-et-manuscrits"
SHELFMARK = re.compile(r"Pelliot chinois (\d{4})(?:[ .,-]+(?:[a-z]+|\d{1,3}))*", re.I)
FOLDER = re.compile(r"Pelliot chinois ([0-9]{4})-([0-9]{4})")
ARK = re.compile(r"https://archivesetmanuscrits.bnf.fr/ark:/12148/(cc[0-9]+[0-9a-z])/?")
DIGITAL = re.compile(r"https?://gallica.bnf.fr/ark:/12148/(btv1[bk][0-9a-z]+)/*")

def value(element):
    return " ".join("".join(element.itertext()).split()) if element is not None else ""

def catalogue_index(workbook):
    with zipfile.ZipFile(workbook) as book:
        strings = [value(s) for s in ET.fromstring(book.read("xl/sharedStrings.xml"))]
        index = {}
        with book.open("xl/worksheets/sheet1.xml") as sheet:
            for _, row in ET.iterparse(sheet, events=("end",)):
                if row.tag != "{%s}row" % NS["x"]:
                    continue
                cells = {}
                for cell in row.findall("x:c", NS):
                    ref = re.match(r"[A-Z]+", cell.get("r")).group()
                    text = cell.findtext("x:v", "", NS)
                    cells[ref] = strings[int(text)] if cell.get("t") == "s" else text
                if cells.get("A") == "Département des Manuscrits":
                    link = ARK.fullmatch(cells.get("D", ""))
                    if link:
                        index[cells["B"]] = link.group(1)
                row.clear()
    return index

def catalogue_titles(component, division=""):
    did = component.find("did")
    if did is not None:
        division = value(did.find("unitid[@type='division']")) or division
    nodes = component.findall("did/unittitle") + component.findall("scopecontent//unittitle")
    for node in nodes:
        title = value(node)
        if title:
            yield " · ".join(filter(None, [division, title]))
    for child in component.findall("c") + component.findall("dsc/c"):
        yield from catalogue_titles(child, division)

def project(folder, index):
    rows = []
    for group in sorted(folder.iterdir()):
        bounds = FOLDER.fullmatch(group.name)
        if not group.is_dir() or not bounds:
            continue
        low, high = map(int, bounds.groups())
        for file in sorted(group.glob("FRBNFEAD*.xml")):
            root = ET.parse(file).getroot()
            did = root.find("archdesc/did")
            if did is None:
                continue
            shelf = value(did.find("unitid[@type='cote']"))
            number = SHELFMARK.fullmatch(shelf)
            if not number or not low <= int(number.group(1)) <= high or not 2001 <= int(number.group(1)) <= 6040:
                continue
            code = value(root.find("eadheader/eadid"))
            assert code == file.stem and code in index
            # Preserve divisions such as Recto and Verso beside their catalogue titles.
            titles = list(dict.fromkeys(catalogue_titles(root.find("archdesc"))))
            images = []
            for dao in root.findall("archdesc/dao"):
                link = DIGITAL.fullmatch(dao.get("href", ""))
                if link and not dao.get("role") and "partir d'un document original" in value(dao.find("daodesc")):
                    if link.group(1) not in images:
                        images.append(link.group(1))
            dates = list(dict.fromkeys(filter(None, [value(d) for d in did.findall("unitdate")])))
            rows.append({"ark": index[code], "shelf": shelf, "titles": titles, "dates": dates,
                         "dimensions": value(did.find("physdesc/dimensions")), "images": images})
    assert rows and len({r["ark"] for r in rows}) == len(rows)
    return sorted(rows, key=lambda r: (int(SHELFMARK.fullmatch(r["shelf"]).group(1)), r["shelf"], r["ark"]))

if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("workbook", type=Path)
    parser.add_argument("folder", type=Path)
    parser.add_argument("--write", action="store_true")
    args = parser.parse_args()
    data = {"provider":"Bibliothèque nationale de France", "source": SOURCE, "asOf": "2026-08-01",
            "license": "Licence ouverte de l’État", "rows": project(args.folder, catalogue_index(args.workbook))}
    target = Path(__file__).resolve().parents[2] / "backend/src/research-sources/data/bnf-pelliot-20260801.json"
    content = (json.dumps(data, ensure_ascii=False, separators=(",", ":")) + "\n").encode()
    if args.write:
        target.write_bytes(content)
    else:
        assert target.read_bytes() == content, "Snapshot differs from the supplied source edition"
    print(len(data["rows"]), len(content), hashlib.sha256(content).hexdigest())
