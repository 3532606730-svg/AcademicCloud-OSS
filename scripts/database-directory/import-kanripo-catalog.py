"""Extract project-published bibliographic facts from the pinned KR-Catalog release."""
import argparse
import hashlib
import json
from pathlib import Path
import re
import tarfile


REVISION = "781711923e2ce6f82f6dacfb8576cd80774b7ec0"
ARCHIVE_SHA256 = "01744c0ae1566da2c0bd5f37a45b8226c5b1742e8192ceba2a1da8dcf5409356"
OUT = Path(__file__).resolve().parents[2] / "backend/src/research-sources/data/kanripo-78171192.json"


def property_value(lines, key):
    match = re.search(r"(?m)^[ \t]*:" + key + r":[ \t]*([^\n]*)$", lines)
    return match[1].strip() if match else ""


def parse_classification(source, subdivision):
    lines = source.splitlines()
    starts = [i for i, line in enumerate(lines) if line.startswith("*** ")]
    for index, start in enumerate(starts):
        end = starts[index + 1] if index + 1 < len(starts) else len(lines)
        entry_id, header = lines[start][4:].split(" ", 1)
        if not re.fullmatch(subdivision + r"\d{4}", entry_id):
            raise ValueError("Unexpected identifier in " + subdivision)
        # A range of juan numbers within a title can itself contain a hyphen.
        parts = re.fullmatch(r"((?:[^()-]|\([^()]*\))+)-([^-]*)-(.*)", header)
        title, era, creator = parts.groups() if parts else (header, "", "")
        body = "\n".join(lines[start + 1:end])
        main = re.split(r"(?m)^\*{4} ", body, maxsplit=1)[0]
        if property_value(main, "KR_ID") not in ("", entry_id):
            raise ValueError("Inconsistent project identifier " + entry_id)
        editions = []
        version = re.search(r"(?ms)^\*{4} 版本[ \t]*\n(.*?)(?=^\*{4} |\Z)", body)
        if version:
            witnesses = re.split(r"(?m)^\*{5} ", version[1])[1:]
            for witness in witnesses:
                name = witness.splitlines()[0].strip()
                edition = property_value(witness, "EDITION")
                value = name + (" " + edition if edition else "")
                if value and value not in editions:
                    editions.append(value)
        yield [entry_id, start + 1, title.strip(), era.strip(), creator.strip(), property_value(main, "_RESP"),
               property_value(main, "EXTENT"), property_value(main, "SOURCE"), "、".join(editions)]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("archive", type=Path, help="Official codeload tar.gz at " + REVISION)
    parser.add_argument("--output", type=Path, default=OUT)
    args = parser.parse_args()
    if hashlib.sha256(args.archive.read_bytes()).hexdigest() != ARCHIVE_SHA256:
        parser.error("Unexpected archive checksum")
    rows = []
    with tarfile.open(args.archive) as archive:
        for member in sorted(archive.getmembers(), key=lambda item: item.name):
            match = re.fullmatch("KR-Catalog-" + REVISION + r"/KR/(KR[1-6][a-z]+)\.txt", member.name)
            if match and member.isfile():
                source = archive.extractfile(member).read().decode("utf-8-sig")
                rows.extend(parse_classification(source, match[1]))
    if len(rows) != 10148 or len({record[0] for record in rows}) != len(rows):
        raise ValueError("Incomplete catalogue or duplicate project identifiers")
    metadata = {"revision": REVISION, "source": "https://github.com/kanripo/KR-Catalog", "attribution": "Kanseki Repository · CC BY-SA 4.0",
                "licence": "https://creativecommons.org/licenses/by-sa/4.0/",
                "fields": ["id", "line", "title", "era", "creator", "responsibility", "extent", "source", "witnesses"]}
    # One row per line gives reviewable diffs without repeating the field names on every record.
    contents = json.dumps(metadata, ensure_ascii=False, separators=(",", ":"))[:-1] + ',"rows":[\n'
    contents += ",\n".join(json.dumps(row, ensure_ascii=False, separators=(",", ":")) for row in rows) + "]}\n"
    args.output.write_text(contents, encoding="utf-8", newline="\n")


if __name__ == "__main__":
    main()
